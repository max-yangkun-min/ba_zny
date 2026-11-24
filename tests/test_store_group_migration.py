"""Legacy grouping fills a scoped immutable layout once; PG exercises startup locking."""
import json
import os
import subprocess
import sys
from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic import command
from blade_agent.host.db import _alembic_config


def prepare(connection, missing=False):
    connection.exec_driver_sql("CREATE TABLE app_analytics_apps(app_id TEXT PRIMARY KEY, short_id TEXT)")
    connection.exec_driver_sql("CREATE TABLE agent_board_task(id TEXT PRIMARY KEY, status TEXT)")
    connection.exec_driver_sql('CREATE TABLE user_preferences(user_id TEXT,"key" TEXT,value TEXT,PRIMARY KEY(user_id,"key"))')
    connection.exec_driver_sql('CREATE TABLE sessions(id TEXT PRIMARY KEY)')
    if not missing:
        connection.exec_driver_sql('CREATE TABLE pack_version(name TEXT,version TEXT,manifest TEXT,files TEXT,digest TEXT,author_user_id TEXT,created_at TEXT,PRIMARY KEY(name,version))')
        connection.exec_driver_sql('CREATE TABLE pack_install(user_id TEXT,name TEXT,version TEXT,enabled BOOLEAN,source TEXT,updated_at TEXT,PRIMARY KEY(user_id,name))')
    for user in ['fresh', 'legacy', 'legacy-off', 'explicit', 'disabled']:
        connection.execute(sa.text('INSERT INTO user_preferences VALUES (:user,\'ui.nav_store_group\',\'true\')'), {'user': user})
    if missing:
        connection.exec_driver_sql('CREATE TABLE users(id TEXT PRIMARY KEY)')
        # This table already existed at the pre-phase1 revision. The real chain
        # now also upgrades its queued input metadata before introducing styles.
        connection.exec_driver_sql('CREATE TABLE queued_chat_messages(id TEXT PRIMARY KEY, session_id TEXT, execution_id TEXT, target_run_id TEXT)')
        # Later main migrations index the tables above and add cleanup state here.
        connection.exec_driver_sql('CREATE TABLE agent_board_task_run(id TEXT PRIMARY KEY, state TEXT, updated_at TEXT, runner_run_id TEXT)')
        connection.exec_driver_sql('INSERT INTO users SELECT user_id FROM user_preferences')
        return
    for user, name, layout, enabled in [
        ('legacy', 'my-layout', [{'op': 'hide', 'target': 'right.browser'}], True),
        ('explicit', 'my-layout.full', [{'op': 'hide', 'target': 'nav.store'}], True),
        ('disabled', 'my-layout.full', [], False),
        ('legacy-off', 'my-layout', [{'op': 'hide', 'target': 'right.browser'}], False),
    ]:
        raw = json.dumps({'name': name, 'version': user, 'title': 'Old', 'layout': layout})
        connection.execute(sa.text("INSERT INTO pack_version VALUES (:name,:user,:raw,'{}','old',:user,'old')"), {'name': name, 'user': user, 'raw': raw})
        connection.execute(sa.text("INSERT INTO pack_install VALUES (:user,:name,:user,:enabled,'user','old')"), {'name': name, 'user': user, 'enabled': enabled})


def verify(connection):
    rows = connection.exec_driver_sql("SELECT i.user_id,i.version,i.updated_at,v.manifest FROM pack_install i JOIN pack_version v ON i.name=v.name AND i.version=v.version WHERE i.name='my-layout.full' ORDER BY i.user_id").fetchall()
    items = {r[0]: r for r in rows}
    assert len(items) == 5
    assert json.loads(items['fresh'][3])['layout'] == [{'op': 'show', 'target': 'nav.store'}]
    assert json.loads(items['legacy'][3])['layout'] == [{'op': 'hide', 'target': 'right.browser'}, {'op': 'show', 'target': 'nav.store'}]
    assert json.loads(items['legacy-off'][3])['layout'] == [{'op': 'show', 'target': 'nav.store'}]
    assert items['explicit'][1:3] == ('explicit', 'old')
    assert items['disabled'][1:3] == ('disabled', 'old')
    assert connection.exec_driver_sql("SELECT count(*) FROM pack_version WHERE digest='old' AND created_at='old'").scalar_one() == 4
    return rows, connection.exec_driver_sql('SELECT count(*) FROM pack_version').scalar_one()


def verify_missing(connection):
    # Start with a versioned old preference schema, without manual pack DDL.
    rows = connection.exec_driver_sql("SELECT manifest FROM pack_version ORDER BY version").scalars().all()
    assert len(rows) == 5
    assert connection.exec_driver_sql("SELECT count(*) FROM user_preferences WHERE \"key\"='style.current' AND value='full'").scalar_one() == 5
    assert all(json.loads(raw)["layout"] == [{"op": "show", "target": "nav.store"}] for raw in rows)
    assert len(sa.inspect(connection).get_foreign_keys("pack_install")) == 1
    assert {"input_kind", "received_at", "time_zone"} <= {
        column["name"] for column in sa.inspect(connection).get_columns("queued_chat_messages")
    }
    return connection.exec_driver_sql("SELECT user_id,version,enabled,updated_at FROM pack_install ORDER BY user_id").fetchall()

@pytest.mark.parametrize("missing", [False, True], ids=["existing-tables", "pre-phase1"])

def test_store_group_migration_sqlite(tmp_path, missing):
    url = f"sqlite:///{tmp_path / 'group.db'}"
    engine = sa.create_engine(url)
    with engine.begin() as connection:
        prepare(connection, missing)
        cfg = _alembic_config(url)
        cfg.attributes['connection'] = connection
        command.stamp(cfg, '4a7d0e3f6b91' if missing else 'f4460a1b2c3d')
        command.upgrade(cfg, 'head')
        check = verify_missing if missing else verify
        before = check(connection)
        command.upgrade(cfg, 'head')
        assert check(connection) == before
    engine.dispose()


@pytest.mark.e2e
@pytest.mark.process
@pytest.mark.parametrize("missing", [False, True], ids=["existing-tables", "pre-phase1"])
def test_store_group_postgres_concurrent_startup(missing):
    url = os.environ.get('PACK_TEST_POSTGRES', '')
    if not url:
        pytest.skip('set PACK_TEST_POSTGRES; required before PR')
    url = url.replace('postgres://', 'postgresql+psycopg://').replace('postgresql://', 'postgresql+psycopg://')
    admin = sa.create_engine(url)
    schema = 'group_' + uuid4().hex
    scoped = sa.engine.make_url(url).update_query_dict({'options': f'-csearch_path={schema}'})
    engine = sa.create_engine(scoped)
    try:
        with admin.begin() as connection:
            connection.exec_driver_sql(f'CREATE SCHEMA {schema}')
        with engine.begin() as connection:
            prepare(connection, missing)
            cfg = _alembic_config(str(scoped))
            cfg.attributes['connection'] = connection
            command.stamp(cfg, '4a7d0e3f6b91' if missing else 'f4460a1b2c3d')
            xmin = None if missing else connection.exec_driver_sql("SELECT xmin::text FROM pack_install WHERE user_id='explicit'").scalar_one()
        for _ in range(2):
            workers = [subprocess.Popen([sys.executable, '-c', 'from blade_agent.host.db import _run_alembic_upgrade; import sys; _run_alembic_upgrade(sys.argv[1])', scoped.render_as_string(hide_password=False)], cwd=Path(__file__).parents[1], stdout=subprocess.PIPE, stderr=subprocess.STDOUT) for _ in range(5)]
            try:
                for worker in workers:
                    output, _ = worker.communicate(timeout=30)
                    assert worker.returncode == 0, output.decode()
            finally:
                for worker in workers:
                    if worker.poll() is None:
                        worker.kill()
                        worker.wait()
            with engine.connect() as connection:
                if missing:
                    snapshot = verify_missing(connection)
                    if xmin is None:
                        xmin = snapshot
                    else:
                        assert snapshot == xmin
                else:
                    assert verify(connection)[1] == 7
                    assert connection.exec_driver_sql("SELECT xmin::text FROM pack_install WHERE user_id='explicit'").scalar_one() == xmin
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.exec_driver_sql(f'DROP SCHEMA IF EXISTS {schema} CASCADE')
        admin.dispose()
