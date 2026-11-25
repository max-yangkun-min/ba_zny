"""Verify the actual navigation data revision on SQLite and PostgreSQL."""

import importlib.util
import json
import os
from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from blade_agent.host.db_models import PackInstallRow, PackVersionRow

_PATH = Path(__file__).parents[1] / "server/alembic/versions/f4706a1b2c3d_unit_navigation.py"
_SPEC = importlib.util.spec_from_file_location("unit_navigation_migration", _PATH)
_MIGRATION = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_MIGRATION)

_TABS = [
    {"id": "apps", "visible": False},
    {"id": "factory", "name": "智能工厂", "icon": "rocket", "open_mode": "panel"},
    {"id": "外链", "name": "办公系统", "url": "http://{HOST}:8001/", "open_mode": "panel"},
    {"id": "hidden-link", "name": "隐藏外链", "url": "https://oa.example", "visible": False},
]


@pytest.fixture(params=[False, pytest.param(True, marks=pytest.mark.e2e)], ids=["sqlite", "postgres"])
def migration_connection(request, tmp_path):
    postgres = request.param
    url = f"sqlite:///{tmp_path / 'navigation.db'}"
    if postgres:
        url = os.environ.get("PACK_TEST_POSTGRES", "")
        if not url:
            pytest.skip("set PACK_TEST_POSTGRES")
        url = url.replace("postgres://", "postgresql+psycopg://").replace("postgresql://", "postgresql+psycopg://")
    engine = sa.create_engine(url)
    try:
        with engine.begin() as conn:
            schema = "unit_navigation_" + uuid4().hex
            if postgres:
                conn.exec_driver_sql(f"CREATE SCHEMA {schema}")
                conn.exec_driver_sql(f"SET LOCAL search_path TO {schema}")
            else:
                conn.exec_driver_sql("PRAGMA foreign_keys=ON")
            conn.exec_driver_sql(
                'CREATE TABLE user_preferences (user_id TEXT NOT NULL, "key" TEXT NOT NULL, '
                'value TEXT NOT NULL, PRIMARY KEY (user_id, "key"))'
            )
            PackVersionRow.__table__.create(conn)
            PackInstallRow.__table__.create(conn)
            with Operations.context(MigrationContext.configure(conn)):
                yield conn
            if postgres:
                conn.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")
    finally:
        engine.dispose()


def _seed(conn, tabs, user="__platform__"):
    raw = json.dumps({"tabs": tabs})
    conn.execute(sa.text('INSERT INTO user_preferences VALUES (:user, :key, :value)'), {
        "user": user, "key": _MIGRATION._KEY, "value": raw,
    })
    return raw


def test_unit_navigation_empty(migration_connection):
    conn = migration_connection
    _MIGRATION.upgrade()
    assert conn.exec_driver_sql("SELECT COUNT(*) FROM pack_install").scalar_one() == 0
    raw = _seed(conn, [])
    _MIGRATION.upgrade()
    assert conn.exec_driver_sql("SELECT COUNT(*) FROM pack_install").scalar_one() == 0
    assert _MIGRATION._preference(conn, _MIGRATION._KEY) == raw
    assert _MIGRATION._preference(conn, _MIGRATION._BACKUP) == raw
    _MIGRATION.downgrade()
    assert _MIGRATION._preference(conn, _MIGRATION._KEY) == raw


def test_unit_navigation_migration(migration_connection):
    conn = migration_connection
    _seed(conn, _TABS, "personal")
    raw = _seed(conn, _TABS)
    _MIGRATION.upgrade()
    assert conn.exec_driver_sql(
        "SELECT user_id,name,version,enabled,source FROM pack_install"
    ).one() == ("__platform__", "unit", "1", True, "unit")
    manifest_raw, files = conn.exec_driver_sql("SELECT manifest,files FROM pack_version").one()
    manifest = json.loads(manifest_raw)
    assert files == "{}"
    portal, hidden = manifest["components"]
    assert portal["id"] == "admin-link.外链"
    assert hidden["id"] == "admin-link.hidden-link"
    assert portal["title"] == "办公系统"
    assert portal["url"] == "http://{HOST}:8001/"
    assert portal["open_mode"] == "window"
    assert manifest["locks"] == {"hidden": ["nav.apps", hidden["id"]]}
    assert manifest["layout"][:4] == [
        {"op": "set", "target": "nav.factory", "title": "智能工厂", "icon": "rocket", "open_mode": "panel"},
        {"op": "move", "region": "nav", "target": "nav.apps", "first": True},
        {"op": "move", "region": "nav", "target": "nav.factory", "after": "nav.apps"},
        {"op": "add", "region": "nav", "component": portal["id"], "after": "nav.factory"},
    ]
    assert _MIGRATION._preference(conn, _MIGRATION._KEY) == raw
    assert _MIGRATION._preference(conn, _MIGRATION._BACKUP) == raw
    assert conn.exec_driver_sql(
        """SELECT user_id FROM user_preferences WHERE "key"='nav.runtime_config' ORDER BY user_id"""
    ).scalars().all() == ["__platform__", "personal"]
    _MIGRATION.upgrade()
    _MIGRATION.downgrade()
    assert _MIGRATION._preference(conn, _MIGRATION._KEY) == raw
    assert conn.exec_driver_sql("SELECT COUNT(*) FROM pack_install").scalar_one() == 0
    _MIGRATION.upgrade()
    assert conn.exec_driver_sql("SELECT version,enabled FROM pack_install").one() == ("1", True)
    assert conn.exec_driver_sql("SELECT manifest FROM pack_version").scalar_one() == manifest_raw


@pytest.mark.parametrize("enabled", [True, False], ids=["enabled", "paused"])
def test_unit_navigation_existing_unit(migration_connection, enabled):
    conn = migration_connection
    raw = _seed(conn, _TABS)
    original = {
        "name": "unit", "kind": "unit", "version": "1", "title": "PR-A 单位",
        "default_style": "full", "strings": {"welcome": "你好"}, "brand": {"name": "原单位", "logo": "assets/logo.png"},
        "locks": {"style": True, "hidden": ["right.phone"]},
        "layout": [{"op": "set", "target": "nav.factory", "title": "单位工厂"}],
    }
    old_files = '{"assets/logo.png":"AQID"}'
    conn.execute(sa.text("""
        INSERT INTO pack_version(name,version,manifest,files,digest,author_user_id,created_at)
        VALUES ('unit','1',:manifest,:files,'original','__platform__',CURRENT_TIMESTAMP)
    """), {"manifest": json.dumps(original), "files": old_files})
    conn.execute(sa.text("""
        INSERT INTO pack_install(user_id,name,version,enabled,source,updated_at)
        VALUES ('__platform__','unit','1',:enabled,'unit',CURRENT_TIMESTAMP)
    """), {"enabled": enabled})
    _MIGRATION.upgrade()
    assert conn.exec_driver_sql("SELECT version,enabled FROM pack_install").one() == ("2", enabled)
    releases = conn.exec_driver_sql("SELECT manifest,files FROM pack_version ORDER BY version").all()
    assert json.loads(releases[0][0]) == original
    assert releases[0][1] == old_files
    new = json.loads(releases[1][0])
    assert new["version"] == "2"
    assert "nav.apps" in new["locks"]["hidden"]
    assert new["components"][0]["title"] == "办公系统"
    status = json.loads(_MIGRATION._preference(conn, _MIGRATION._STATUS))
    assert status["outcome"] == "merged"
    assert new["default_style"] == "full"
    assert new["strings"] == original["strings"]
    assert new["brand"] == original["brand"]
    assert new["locks"]["style"] is True
    assert "right.phone" in new["locks"]["hidden"]
    assert new["layout"][-1] == original["layout"][-1]
    assert releases[1][1] == old_files
    assert _MIGRATION._preference(conn, _MIGRATION._KEY) == raw
    assert _MIGRATION._preference(conn, _MIGRATION._BACKUP) == raw
    _MIGRATION.downgrade()
    assert _MIGRATION._preference(conn, _MIGRATION._KEY) == raw
    assert conn.exec_driver_sql("SELECT version,enabled FROM pack_install").one() == ("1", enabled)
    _MIGRATION.upgrade()
    assert conn.exec_driver_sql("SELECT version,enabled FROM pack_install").one() == ("2", enabled)
    assert conn.exec_driver_sql("SELECT COUNT(*) FROM pack_version").scalar_one() == 2


def test_migration_preserves_existing_unit_navigation_anchors(migration_connection):
    conn = migration_connection
    fixture_path = Path(__file__).parents[1] / "ba/internal/pack/testdata/unit-navigation-anchors.json"
    fixture = json.loads(fixture_path.read_text())
    _seed(conn, fixture["legacy"]["tabs"])
    conn.execute(sa.text("""
        INSERT INTO pack_version(name,version,manifest,files,digest,author_user_id,created_at)
        VALUES ('unit','1',:manifest,:files,'original','__platform__',CURRENT_TIMESTAMP)
    """), {"manifest": json.dumps(fixture["previous_unit"]), "files": json.dumps(fixture["files"])})
    conn.exec_driver_sql("""
        INSERT INTO pack_install(user_id,name,version,enabled,source,updated_at)
        VALUES ('__platform__','unit','1',true,'unit',CURRENT_TIMESTAMP)
    """)
    style_manifest = json.dumps(fixture["style"])
    conn.execute(sa.text("""
        INSERT INTO pack_version(name,version,manifest,files,digest,author_user_id,created_at)
        VALUES ('office-style','1',:manifest,:files,'style','__platform__',CURRENT_TIMESTAMP)
    """), {"manifest": style_manifest, "files": json.dumps(fixture["style_files"])})
    conn.exec_driver_sql("""
        INSERT INTO pack_install(user_id,name,version,enabled,source,updated_at)
        VALUES ('__platform__','office-style','1',true,'library',CURRENT_TIMESTAMP)
    """)
    conn.exec_driver_sql("INSERT INTO user_preferences VALUES ('alice','style.current','office-style')")
    _MIGRATION.upgrade()
    migrated = json.loads(conn.exec_driver_sql(
        "SELECT manifest FROM pack_version WHERE name='unit' AND version='2'"
    ).scalar_one())
    assert migrated["layout"] == fixture["migrated_layout"]
    assert migrated["components"] == [fixture["migrated_link"], *fixture["previous_unit"]["components"]]
    assert migrated["locks"] == {"hidden": ["nav.apps"]}
    assert conn.exec_driver_sql("SELECT manifest FROM pack_version WHERE name='office-style'").scalar_one() == style_manifest
    assert conn.exec_driver_sql("SELECT value FROM user_preferences WHERE user_id='alice'").scalar_one() == "office-style"


_SITE_VISITS_PATH = _PATH.with_name("f4706b1c2d3e_unit_site_visits.py")
_SITE_VISITS_SPEC = importlib.util.spec_from_file_location("unit_site_visits_migration", _SITE_VISITS_PATH)
_SITE_VISITS_MIGRATION = importlib.util.module_from_spec(_SITE_VISITS_SPEC)
_SITE_VISITS_SPEC.loader.exec_module(_SITE_VISITS_MIGRATION)


@pytest.mark.parametrize(("visible", "icon_only", "paused"), [
    (True, False, False), (False, False, False), (True, True, False), (True, False, True),
])
def test_site_visits_migration_with_existing_navigation(migration_connection, visible, icon_only, paused):
    conn = migration_connection
    _seed(conn, _TABS)
    _MIGRATION.upgrade()
    if paused:
        conn.exec_driver_sql("UPDATE pack_install SET enabled=false WHERE user_id='__platform__' AND name='unit'")
    existing = _MIGRATION._installation(conn)
    if icon_only:
        document = json.loads(existing.manifest)
        document["layout"].append({"op": "set", "target": "sidebar.visits", "icon": "chart"})
        conn.execute(sa.text("UPDATE pack_version SET manifest=:manifest WHERE name='unit' AND version=:version"), {
            "manifest": json.dumps(document), "version": existing.version,
        })
        existing = _MIGRATION._installation(conn)
    raw = json.dumps({"visible": visible})
    conn.execute(sa.text('INSERT INTO user_preferences VALUES (:user, :key, :value)'), {
        "user": "__platform__", "key": _SITE_VISITS_MIGRATION._KEY, "value": raw,
    })
    _SITE_VISITS_MIGRATION.upgrade()
    assert _MIGRATION._preference(conn, _SITE_VISITS_MIGRATION._KEY) == raw
    assert _MIGRATION._preference(conn, _SITE_VISITS_MIGRATION._BACKUP) == raw

    installed = _MIGRATION._installation(conn)
    current = json.loads(installed.manifest)
    previous = json.loads(existing.manifest)
    assert bool(installed.enabled) is not paused
    assert current["components"] == previous["components"]
    assert current["locks"] == previous["locks"]
    if visible:
        assert current["layout"] == [*previous["layout"], {"op": "show", "target": "sidebar.visits"}]
        assert installed.version != existing.version
    else:
        assert installed.version == existing.version
    _SITE_VISITS_MIGRATION.downgrade()
    assert _MIGRATION._preference(conn, _SITE_VISITS_MIGRATION._KEY) == raw
    assert _MIGRATION._installation(conn) == existing


@pytest.mark.parametrize(("only_visits", "last_version"), [(False, "3"), (True, "2")], ids=["both", "visits-only"])
def test_downgrade_restores_preferences_after_version_pruning(migration_connection, only_visits, last_version):
    conn = migration_connection
    conn.exec_driver_sql("""
        INSERT INTO pack_version(name,version,manifest,files,digest,author_user_id,created_at)
        VALUES ('unit','1','{"kind":"unit","name":"unit","title":"底版"}','{}','original','__platform__',CURRENT_TIMESTAMP)
    """)
    _MIGRATION._select_release(conn, "1", False)
    if not only_visits:
        navigation = _seed(conn, _TABS)
        _MIGRATION.upgrade()
    visits = '{"visible":true}'
    conn.execute(sa.text('INSERT INTO user_preferences VALUES (:user, :key, :value)'), {
        "user": "__platform__", "key": _SITE_VISITS_MIGRATION._KEY, "value": visits,
    })
    _SITE_VISITS_MIGRATION.upgrade()
    assert _MIGRATION._installation(conn).version == last_version
    conn.execute(sa.text("DELETE FROM pack_version WHERE name='unit' AND version<>:current"), {"current": last_version})
    _SITE_VISITS_MIGRATION.downgrade()
    assert _MIGRATION._preference(conn, _SITE_VISITS_MIGRATION._KEY) == visits
    if not only_visits:
        _MIGRATION.downgrade()
        assert _MIGRATION._preference(conn, _MIGRATION._KEY) == navigation
    assert _MIGRATION._installation(conn).version == last_version
    assert not _MIGRATION._installation(conn).enabled


@pytest.mark.parametrize("site_visits", [False, True], ids=["navigation", "site-visits"])
def test_preference_conflict_keeps_both_values_and_reuses_converted_unit(migration_connection, caplog, site_visits):
    conn = migration_connection
    migration = _SITE_VISITS_MIGRATION if site_visits else _MIGRATION
    raw = json.dumps({"visible": True} if site_visits else {"tabs": _TABS})
    backup = json.dumps({"visible": False} if site_visits else {"tabs": []})
    insert = sa.text('INSERT INTO user_preferences VALUES (:user, :key, :value)')
    conn.execute(insert, {"user": "__platform__", "key": migration._KEY, "value": raw})
    conn.execute(insert, {"user": "__platform__", "key": migration._BACKUP, "value": backup})

    migration.upgrade()
    migration.upgrade()
    assert migration._BACKUP in caplog.text
    assert _MIGRATION._preference(conn, migration._KEY) == raw
    assert _MIGRATION._preference(conn, migration._BACKUP) == backup
    assert conn.exec_driver_sql("SELECT COUNT(*) FROM pack_version").scalar_one() == 1
    assert _MIGRATION._installation(conn).version == "1"

    migration.downgrade()
    assert _MIGRATION._preference(conn, migration._KEY) == raw
    conn.execute(sa.text('DELETE FROM user_preferences WHERE user_id=:user AND "key"=:key'), {
        "user": "__platform__", "key": migration._KEY,
    })
    migration.downgrade()
    assert _MIGRATION._preference(conn, migration._KEY) == backup
