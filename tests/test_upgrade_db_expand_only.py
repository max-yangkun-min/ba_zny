"""Exercise the v2612 revision bridge and the rows kept by expand-only DDL."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext

from blade_agent.host import db

_HEAD = "f4706c1c2d3e"
_STARTS = {
    "v2608.0.8": "c5d6e7f8a9b0",
    "v2608.0.9": "63fa293719a1",
    "v2610.0.2": "a2c5e8f1b403",
    "v2610.0.7": "c821a43f019d",
    "v2610.0.8": "b71c2d3e4f50",
    "v2612.0.0-beta.102": "d4673b1c2d3e",
    "v2612.0.0-beta.103": "f274c19d0a82",
    "v2612.0.0-beta.108": "8b0e2d7c4a16",
    "v2612.0.0-beta.109": "e74c92b1a603",
    "main": "f4706b1c2d3e",
}


@pytest.fixture(params=["sqlite", "postgres"])
def database_url(request, tmp_path, monkeypatch):
    monkeypatch.delenv("BLADE_AGENT_DATABASE_URL", raising=False)
    if request.param == "sqlite":
        yield f"sqlite:///{tmp_path / 'upgrade.db'}"
        return
    url = os.environ.get("BLADE_AGENT_TEST_PG_URL")
    if not url:
        pytest.skip("set BLADE_AGENT_TEST_PG_URL")
    admin = sa.create_engine(url.replace("postgresql://", "postgresql+psycopg://"))
    schema = "upgrade_db_" + uuid4().hex
    try:
        with admin.begin() as conn:
            conn.exec_driver_sql(f"CREATE SCHEMA {schema}")
        yield admin.url.update_query_dict({"options": f"-csearch_path={schema}"}).render_as_string(hide_password=False)
    finally:
        with admin.begin() as conn:
            conn.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")
        admin.dispose()


def _seed(conn):
    inspector = sa.inspect(conn)
    tables = set(inspector.get_table_names())
    session_columns = {c["name"] for c in inspector.get_columns("sessions")}
    conn.exec_driver_sql("INSERT INTO sessions(id,intent,created_at,updated_at) VALUES('old','old','t','t')")
    template = ("template_id", "primary_skill_id", "bound_skill_id", "entry_type")
    if set(template) <= session_columns:
        conn.exec_driver_sql("""
            UPDATE sessions SET template_id='skill_editor', primary_skill_id='primary',
                                bound_skill_id='bound', entry_type='entry' WHERE id='old'
        """)

    label = False
    if "app_analytics_apps" in tables:
        columns = {c["name"] for c in inspector.get_columns("app_analytics_apps")}
        label = "url_label" in columns
        conn.exec_driver_sql("""
            INSERT INTO app_analytics_apps(app_id,owner_id,created_at,updated_at) VALUES('app','user','t','t')
        """)
        if label:
            conn.exec_driver_sql("UPDATE app_analytics_apps SET url_label='keep-label' WHERE app_id='app'")

    rows = {
        "session_runtime": {"session_id": "old", "runtime_type": "daemon", "bound_at": "t"},
        "pending_chat_messages": {"id": 17, "session_id": "old", "message": "queued once", "created_at": "t"},
        "phone_devices": {"id": "old", "user_id": "user", "serial": "device", "label": "Phone", "created_at": "t"},
        "connector_approvals": {
            "id": "old", "owner_id": "user", "call_key": "call", "session_id": "old",
            "request_id": "request", "execution_id": "run", "adapter": "adapter", "payload": "{}",
            "digest": "digest", "state": "pending", "revision": 1, "created_at": 1,
            "expires_at": 2, "updated_at": 1,
        },
        "action_approval_events": {
            "id": "event", "owner_id": "user", "approval_id": "old", "kind": "created",
            "revision": 1, "created_at": 1,
        },
    }
    if "queued_chat_messages" in tables:
        del rows["pending_chat_messages"]
    saved = []
    for name, values in rows.items():
        if name in tables:
            table = sa.Table(name, sa.MetaData(), autoload_with=conn)
            conn.execute(table.insert().values(**values))
            saved.append((table, conn.execute(table.select()).one()))

    project = sa.Table("agent_board_project", sa.MetaData(), autoload_with=conn)
    fields = dict(user_id="user", name="Old", created_at="t", updated_at="t")
    if "workspace_key" in project.c:
        fields["workspace_key"] = "old-project"
    project_id = conn.execute(project.insert().values(**fields).returning(project.c.id)).scalar_one()
    if "agent_board_project_runtime" in tables:
        runtime = sa.Table("agent_board_project_runtime", sa.MetaData(), autoload_with=conn)
        conn.execute(runtime.insert().values(project_id=project_id, runtime_type="sandbox", bound_at="t"))
        saved.append((runtime, conn.execute(runtime.select()).one()))

    cleanup = {}
    if "agent_board_task_run" in tables:
        task = sa.Table("agent_board_task", sa.MetaData(), autoload_with=conn)
        task_id = conn.execute(task.insert().values(
            project_id=project_id, created_at="t", updated_at="t",
        ).returning(task.c.id)).scalar_one()
        run = sa.Table("agent_board_task_run", sa.MetaData(), autoload_with=conn)
        cleanup = {
            key: value for key, value in {
                "cleaned_at": "original", "cleanup_state": "done",
                "cleanup_lease_until": "lease", "cleanup_attempts": 3,
            }.items() if key in run.c
        }
        conn.execute(run.insert().values(
            project_id=project_id, task_id=task_id, generation=1, created_at="t", updated_at="t", **cleanup,
        ))

    if "action_origins" in tables and "private_read" in {c["name"] for c in inspector.get_columns("action_origins")}:
        conn.exec_driver_sql("INSERT INTO action_origins(owner_id,id,payload,private_read) VALUES('user','old','{}',1)")
        private_read = True
    else:
        private_read = False
    return saved, label, set(template) <= session_columns, cleanup, private_read, project_id


def _assert_upgraded(conn, before):
    saved, label, template, cleanup, private_read, project_id = before
    assert conn.exec_driver_sql("SELECT version_num FROM alembic_version").all() == [(_HEAD,)]
    inspector = sa.inspect(conn)
    columns = [c for c in inspector.get_columns("app_analytics_apps") if c["name"] == "url_label"]
    assert len(columns) == 1
    assert columns[0]["nullable"] and isinstance(columns[0]["type"], sa.Text)
    if label:
        assert conn.exec_driver_sql("SELECT url_label FROM app_analytics_apps WHERE app_id='app'").scalar_one() == "keep-label"
    for table, original in saved:
        assert conn.execute(table.select()).one() == original
    if any(table.name == "pending_chat_messages" for table, _ in saved):
        # There was no conversion for rows inserted at a revision already using the new queue.
        assert conn.exec_driver_sql(
            "SELECT content,status FROM queued_chat_messages WHERE id='qm_legacy_17'"
        ).all() == [("queued once", "pending")]
        assert conn.exec_driver_sql("SELECT paused FROM session_message_queues WHERE session_id='old'").scalar_one()
    if template:
        assert conn.exec_driver_sql("""
            SELECT template_id,primary_skill_id,bound_skill_id,entry_type FROM sessions WHERE id='old'
        """).one() == ("skill_editor", "primary", "bound", "entry")
    if cleanup:
        names = ",".join(cleanup)
        assert conn.exec_driver_sql(f"SELECT {names} FROM agent_board_task_run").one() == tuple(cleanup.values())
        assert "idx_agent_board_task_run_cleanup_state" in {
            index["name"] for index in inspector.get_indexes("agent_board_task_run")
        }
    if private_read:
        assert conn.exec_driver_sql("SELECT private_read FROM action_origins WHERE id='old'").scalar_one() == 1

    conn.exec_driver_sql("INSERT INTO sessions(id,intent,created_at,updated_at) VALUES('new','new','t','t')")
    conn.exec_driver_sql("INSERT INTO anonymous_sessions(session_id,created_by) VALUES('new','user')")
    conn.exec_driver_sql("DELETE FROM sessions WHERE id='new'")
    assert conn.exec_driver_sql("SELECT COUNT(*) FROM anonymous_sessions WHERE session_id='new'").scalar_one() == 0
    new_project = conn.exec_driver_sql("""
        INSERT INTO agent_board_project(user_id,name,workspace_key,created_at,updated_at)
        VALUES('user','New','new-project','t','t') RETURNING id
    """).scalar_one()
    task = db.db_models.AgentBoardTask.__table__
    task_id = conn.execute(task.insert().values(
        project_id=new_project, status="todo", created_at="t", updated_at="t",
    ).returning(task.c.id)).scalar_one()
    run = db.db_models.AgentBoardTaskRun.__table__
    conn.execute(run.insert().values(
        project_id=new_project, task_id=task_id, generation=1, created_at="t", updated_at="t",
    ))
    project = db.db_models.AgentBoardProject.__table__
    conn.execute(project.delete().where(project.c.id.in_([new_project, project_id])))
    assert conn.execute(run.select()).all() == []
    if inspector.has_table("agent_board_project_runtime"):
        assert conn.exec_driver_sql("SELECT COUNT(*) FROM agent_board_project_runtime").scalar_one() == 0

    if conn.dialect.name == "sqlite":
        assert conn.exec_driver_sql("PRAGMA foreign_key_check").all() == []
    ctx = MigrationContext.configure(conn, opts={"include_object": db._include_schema_object})
    assert compare_metadata(ctx, db.db_models.Base.metadata) == []


@pytest.mark.parametrize("release", _STARTS)
def test_release_revision_upgrades_to_single_head(database_url, release, monkeypatch):
    url = database_url
    config = db._alembic_config(url)
    revision = _STARTS[release]
    command.upgrade(config, revision)
    engine = sa.create_engine(url)
    try:
        with engine.begin() as conn:
            assert conn.exec_driver_sql("SELECT version_num FROM alembic_version").all() == [(revision,)]
            before = _seed(conn)
        if engine.dialect.name == "sqlite":
            db.prepare_business_database(engine.url.database)
        else:
            monkeypatch.setenv("BLADE_AGENT_DATABASE_URL", url)
            db.prepare_business_database("unused.db")
        with engine.connect() as conn:
            if conn.dialect.name == "sqlite":
                conn.exec_driver_sql("PRAGMA foreign_keys=ON")
            _assert_upgraded(conn, before)
    finally:
        engine.dispose()


def test_empty_sqlite_startup_registers_history_tables(tmp_path, monkeypatch):
    from blade_agent.server import startup_paths

    monkeypatch.delenv("BLADE_AGENT_DATABASE_URL", raising=False)
    monkeypatch.setenv("WORKSPACE_PATH", str(tmp_path))
    startup_paths.migrate_database()
    engine = sa.create_engine(f"sqlite:///{tmp_path / '.sessions.db'}")
    try:
        with engine.connect() as conn:
            assert conn.exec_driver_sql("SELECT version_num FROM alembic_version").all() == [(_HEAD,)]
            inspector = sa.inspect(conn)
            for table, pk, parent in (
                ("session_history_projection", ["session_id"], "sessions"),
                ("session_request_evidence", ["session_id", "client_request_id"], "session_history_projection"),
                ("session_history_query_refs", ["session_id", "ref_kind", "ref_key", "line_seq"], "session_history_projection"),
            ):
                assert inspector.get_pk_constraint(table)["constrained_columns"] == pk
                fk, = inspector.get_foreign_keys(table)
                assert fk["referred_table"] == parent
                assert fk["options"]["ondelete"] == "CASCADE"
    finally:
        engine.dispose()


@pytest.mark.parametrize("database_url", ["postgres"], indirect=True)
@pytest.mark.parametrize("phase", ["advisory lock", "migration DDL"])
def test_postgres_migration_lock_timeout(database_url, phase, monkeypatch):
    command.upgrade(db._alembic_config(database_url), "f4706b1c2d3e")
    engine = sa.create_engine(database_url)
    try:
        monkeypatch.setattr(db, "_PG_ALEMBIC_LOCK_TIMEOUT", "100ms")
        if phase == "migration DDL":
            with engine.begin() as conn:
                conn.exec_driver_sql("ALTER TABLE app_analytics_apps DROP COLUMN url_label")
        with engine.begin() as blocker:
            if phase == "advisory lock":
                blocker.execute(sa.text("SELECT pg_advisory_xact_lock(:key)"), {"key": db._PG_ALEMBIC_LOCK_KEY})
            else:
                blocker.exec_driver_sql("LOCK TABLE app_analytics_apps IN ACCESS SHARE MODE")
            with pytest.raises(RuntimeError, match=rf"{phase} timed out.*SQLSTATE 55P03"):
                db._run_alembic_upgrade(database_url)
            assert blocker.exec_driver_sql("SELECT version_num FROM alembic_version").all() == [("f4706b1c2d3e",)]
        db._run_alembic_upgrade(database_url)
        with engine.connect() as conn:
            assert conn.exec_driver_sql("SELECT version_num FROM alembic_version").all() == [(_HEAD,)]
    finally:
        engine.dispose()


def test_sqlite_repairs_existing_subagent_columns_without_losing_children(tmp_path):
    url = f"sqlite:///{tmp_path / 'partial-subagent.db'}"
    cfg = db._alembic_config(url)
    command.upgrade(cfg, "e81ab940c732")
    engine = sa.create_engine(url)
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql("ALTER TABLE sessions ADD COLUMN parent_session_id TEXT")
            conn.exec_driver_sql("ALTER TABLE sessions ADD COLUMN subagent_name TEXT")
            conn.exec_driver_sql("CREATE UNIQUE INDEX uq_sessions_parent_subagent_name ON sessions(parent_session_id,subagent_name) WHERE parent_session_id IS NOT NULL")
            conn.exec_driver_sql("INSERT INTO sessions(id,intent,created_at,updated_at) VALUES('parent','thread','t','t')")
            conn.exec_driver_sql("INSERT INTO sessions(id,intent,created_at,updated_at,parent_session_id,subagent_name) VALUES('child','child','t','t','parent','worker')")
            conn.exec_driver_sql("INSERT INTO anonymous_sessions(session_id,created_by) VALUES('parent','user')")
        command.upgrade(cfg, "d4673a1b2c3d")
        with engine.connect() as conn:
            assert conn.exec_driver_sql("PRAGMA foreign_key_check").all() == []
            assert conn.exec_driver_sql("SELECT * FROM anonymous_sessions").all() == [("parent", "user")]
            assert conn.exec_driver_sql("SELECT subagent_name FROM sessions WHERE id='child'").scalar_one() == "worker"
            with pytest.raises(sa.exc.IntegrityError, match="ck_sessions_subagent_name"):
                conn.exec_driver_sql("UPDATE sessions SET subagent_name=NULL WHERE id='child'")
            with pytest.raises(sa.exc.IntegrityError, match="ck_sessions_subagent_create_req"):
                conn.exec_driver_sql("UPDATE sessions SET subagent_readonly=TRUE WHERE id='child'")
    finally:
        engine.dispose()


def test_sqlite_feedback_upgrade_repairs_a_partially_created_schema(tmp_path):
    url = f"sqlite:///{tmp_path / 'partial-feedback.db'}"
    cfg = db._alembic_config(url)
    command.upgrade(cfg, "d9a10b45c721")
    engine = sa.create_engine(url)
    try:
        with engine.begin() as conn:
            thread = db.db_models.Base.metadata.tables["feedback_thread"]
            thread.create(conn)
            conn.exec_driver_sql("DROP INDEX idx_feedback_thread_user")
            conn.exec_driver_sql("""
                INSERT INTO feedback_thread(id,user_id,title,created_at,last_message_at,updated_at)
                VALUES('thread','user','keep','t','t','t')
            """)
        command.upgrade(cfg, "c1f7a3b9d042")
        with engine.connect() as conn:
            inspector = sa.inspect(conn)
            for table in ("feedback_thread", "feedback_message", "feedback_attachment", "feedback_webhook"):
                assert inspector.has_table(table)
            assert {i["name"] for i in inspector.get_indexes("feedback_thread")} == {
                "idx_feedback_thread_user", "idx_feedback_thread_admin",
            }
            assert conn.exec_driver_sql("SELECT id,title FROM feedback_thread").all() == [("thread", "keep")]
    finally:
        engine.dispose()


@pytest.mark.parametrize("missing", ["scheduled_tasks", "scheduled_task_runs"])
def test_sqlite_schedule_upgrade_handles_one_missing_source_and_multiple_runs(tmp_path, missing):
    url = f"sqlite:///{tmp_path / 'partial-scheduler.db'}"
    cfg = db._alembic_config(url)
    command.upgrade(cfg, "a6b7c8d9e013")
    engine = sa.create_engine(url)
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql(f"DROP TABLE {missing}")
            conn.exec_driver_sql("INSERT INTO sessions(id,intent,created_at,updated_at) VALUES('s','scheduled','t','t')")
            if missing == "scheduled_tasks":
                conn.exec_driver_sql("""
                    INSERT INTO scheduled_task_runs(id,task_id,user_id,session_id,status,triggered_at) VALUES
                    ('a','old','user','s','done','2026-01-01'),
                    ('b','earlier-id','user','s','done','2026-02-01'),
                    ('c','latest','user','s','done','2026-02-01')
                """)
        command.upgrade(cfg, "3535a1b2c3d4")
        with engine.connect() as conn:
            contexts = conn.exec_driver_sql("SELECT * FROM scheduled_task_sessions").all()
            if missing == "scheduled_tasks":
                assert contexts == [("s", "latest", "{}")]
                assert "script_output" in {c["name"] for c in sa.inspect(conn).get_columns("scheduled_task_runs")}
            else:
                assert contexts == []
                assert "script" in {c["name"] for c in sa.inspect(conn).get_columns("scheduled_tasks")}
    finally:
        engine.dispose()
