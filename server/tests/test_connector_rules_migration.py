"""PostgreSQL schema acceptance; SQLite cannot prove production migration behavior."""
import os
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
import sqlalchemy as sa
from alembic import command

from blade_agent.host.db import _alembic_config, _run_alembic_upgrade


@pytest.mark.e2e
def test_connector_rules_postgres_migration():
    endpoint = os.getenv("BLADE_AGENT_TEST_PG_URL")
    if not endpoint:
        pytest.skip("BLADE_AGENT_TEST_PG_URL not configured")
    endpoint = endpoint.replace("postgresql://", "postgresql+psycopg://")
    admin = sa.create_engine(endpoint)
    schema = "connector_rules_" + uuid.uuid4().hex
    with admin.begin() as conn:
        conn.execute(sa.text(f'CREATE SCHEMA "{schema}"'))
    url = sa.engine.make_url(endpoint).update_query_dict({"options": f"-csearch_path={schema}"})
    url_string = url.render_as_string(hide_password=False)
    engine = sa.create_engine(url)
    try:
        # Existing deployment, then additive upgrade; no credential/config backfill.
        command.upgrade(_alembic_config(url_string), "e4269a1b2c3d")
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(lambda _: _run_alembic_upgrade(url_string), range(2)))
        with engine.begin() as conn:
            assert conn.scalar(sa.text("SELECT count(*) FROM connector_rule_setting")) == 0
            conn.execute(sa.text("INSERT INTO connector_rule_setting VALUES ('org','alice','mail','send','off')"))
        _run_alembic_upgrade(url_string)
        with engine.connect() as conn:
            assert conn.scalar(sa.text("SELECT value FROM connector_rule_setting")) == "off"
        with pytest.raises(sa.exc.IntegrityError), engine.begin() as conn:
            conn.execute(sa.text("INSERT INTO connector_rule_setting VALUES ('org','alice','mail','bad','bad')"))
        # Explicit schema downgrade loses overrides only; re-upgrade is clean.
        command.downgrade(_alembic_config(url_string), "e4269a1b2c3d")
        _run_alembic_upgrade(url_string)
        with engine.connect() as conn:
            assert conn.scalar(sa.text("SELECT count(*) FROM connector_rule_setting")) == 0
        # Full fresh bootstrap at head, separate from the old-head path.
        with engine.begin() as conn:
            conn.execute(sa.text(f'DROP SCHEMA "{schema}" CASCADE'))
            conn.execute(sa.text(f'CREATE SCHEMA "{schema}"'))
        _run_alembic_upgrade(url_string)
        with engine.connect() as conn:
            assert conn.scalar(sa.text("SELECT count(*) FROM connector_rule_setting")) == 0
    finally:
        engine.dispose()
        with admin.begin() as conn:
            conn.execute(sa.text(f'DROP SCHEMA "{schema}" CASCADE'))
        admin.dispose()
