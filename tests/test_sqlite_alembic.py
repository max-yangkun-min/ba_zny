"""Shared SQLite preparation: data retention, atomic recovery and process locking."""

from __future__ import annotations

import json
import sqlite3
import subprocess
import sys

import pytest
import sqlalchemy as sa
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from sqlalchemy.schema import CreateTable

from blade_agent.host import db


@pytest.fixture(autouse=True)
def sqlite_only(monkeypatch):
    monkeypatch.delenv("BLADE_AGENT_DATABASE_URL", raising=False)
    db.dispose_all()
    yield
    db.dispose_all()


def _snapshot(path):
    with sqlite3.connect(path) as connection:
        tables = sorted(
            row[0]
            for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        )
        return (
            connection.execute(
                "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name"
            ).fetchall(),
            {
                name: connection.execute(
                    f'SELECT * FROM "{name}" ORDER BY rowid'
                ).fetchall()
                for name in tables
            },
        )


def _legacy(path):
    """Pre-Alembic file: old rebuild shapes, a parent and its user annotation."""
    metadata = db.db_models.Base.metadata
    engine = sa.create_engine(f"sqlite:///{path}")
    metadata.create_all(engine)
    with engine.begin() as connection:
        connection.exec_driver_sql("PRAGMA legacy_alter_table=ON")
        for name in (
            "sandbox_port_pool",
            "app_dev_port_lease",
            "llm_payloads",
            "payload_annotations",
            "daemon_instances",
        ):
            table = metadata.tables[name].to_metadata(sa.MetaData())
            if name == "sandbox_port_pool":
                table = sa.Table(
                    name,
                    sa.MetaData(),
                    sa.Column("host_port", sa.Integer, primary_key=True),
                    sa.Column("user_id", sa.Text),
                    sa.Column("allocated_at", sa.Float),
                    sa.Column("released_at", sa.Float),
                )
            elif name == "app_dev_port_lease":
                table.append_column(sa.Column("service_name", sa.Text))
                table.c.id.nullable = True
            elif name == "llm_payloads":
                table.c.request_body_json.nullable = False
            elif name == "payload_annotations":
                table.c.anchor_offset.nullable = False
                table.c.anchor_length.nullable = False
                table.c.id.nullable = True
                metadata.tables["llm_payloads"].to_metadata(table.metadata)
            else:
                table.append_column(
                    sa.Column("key", sa.Text, nullable=False, unique=True)
                )
            connection.exec_driver_sql(
                f'ALTER TABLE "{name}" RENAME TO "{name}_before"'
            )
            connection.exec_driver_sql(
                str(CreateTable(table).compile(dialect=engine.dialect))
            )
            connection.exec_driver_sql(f'DROP TABLE "{name}_before"')
            if name != "sandbox_port_pool":
                for index in metadata.tables[name].indexes:
                    index.create(connection)
        connection.exec_driver_sql(
            "INSERT INTO sandbox_port_pool VALUES(25000,'user',1,2)"
        )
        connection.exec_driver_sql(
            "INSERT INTO app_dev_port_lease(id,host_id,scope_kind,scope_id,runtime_user_id,host_port,acquired_at,created_at,updated_at,service_name) VALUES(1,'host','sandbox','scope','user',25001,'2026','2026','2026','dev')"
        )
        connection.exec_driver_sql(
            "INSERT INTO llm_payloads(id,session_id,loop_name,seq,model,request_body_json,started_at) VALUES('p1','s1','root',1,'model','{}','2026')"
        )
        connection.exec_driver_sql(
            "INSERT INTO payload_annotations(id,payload_id,session_id,anchor_text,anchor_offset,anchor_length,comment,created_at,updated_at) VALUES('a1','p1','s1','text',0,4,'user note','2026','2026')"
        )
        connection.exec_driver_sql(
            "INSERT INTO daemon_instances(id,user_id,machine_id,label,allowed_paths,agent_runtimes,created_at,key) VALUES('d1','user','m1','label','[]','[]','2026','old-secret')"
        )
    engine.dispose()


def _assert_no_drift(path):
    with sa.create_engine(f"sqlite:///{path}").connect() as connection:
        context = MigrationContext.configure(
            connection, opts={"include_object": db._include_schema_object}
        )
        assert compare_metadata(context, db.db_models.Base.metadata) == []


@pytest.mark.parametrize(
    "previous", ["base", "b92fe418c6a0", "3535a1b2c3d4"], ids=["empty", "connectors", "scheduler"]
)
def test_alembic_full_sqlite_chain_matches_models(tmp_path, previous):
    path = tmp_path / "full.db"
    config = db._alembic_config(f"sqlite:///{path}")
    command.upgrade(config, previous)
    command.upgrade(config, "head")
    _assert_no_drift(path)


@pytest.mark.parametrize("legacy", [False, True], ids=["current", "old-rebuilds"])
def test_legacy_bootstrap_keeps_user_data_and_child_rows(tmp_path, legacy):
    path = tmp_path / "legacy.db"
    if legacy:
        _legacy(path)
    else:
        db.db_models.Base.metadata.create_all(sa.create_engine(f"sqlite:///{path}"))
    with sqlite3.connect(path) as connection:
        connection.execute(
            "INSERT INTO feedback_thread "
            "(id,user_id,title,created_at,last_message_at,updated_at) "
            "VALUES('feedback-1','user','Keep my feedback','2026','2026','2026')"
        )
        connection.execute(
            "INSERT INTO feedback_message "
            "(id,thread_id,author_id,author_role,body,created_at) "
            "VALUES('message-1','feedback-1','user','user','Keep my message','2026')"
        )
    db.get_sessionmaker(path)
    _assert_no_drift(path)
    with sqlite3.connect(path) as connection:
        assert (
            connection.execute("SELECT version_num FROM alembic_version").fetchone()[0]
            == db.sqlite_target_revision()
        )
        assert connection.execute(
            "SELECT title FROM feedback_thread WHERE id='feedback-1'"
        ).fetchone() == ("Keep my feedback",)
        assert connection.execute(
            "SELECT body FROM feedback_message WHERE id='message-1'"
        ).fetchone() == ("Keep my message",)
        if legacy:
            assert connection.execute(
                "SELECT comment FROM payload_annotations WHERE id='a1'"
            ).fetchone() == ("user note",)
            assert connection.execute("SELECT id FROM llm_payloads").fetchall() == [
                ("p1",)
            ]
            assert connection.execute(
                "SELECT user_id,host_port FROM sandbox_port_pool"
            ).fetchone() == ("user", 25000)
            assert connection.execute(
                "SELECT last_command FROM app_dev_port_lease"
            ).fetchone() == ("dev",)
            assert connection.execute(
                "SELECT id,machine_id FROM daemon_instances"
            ).fetchone() == ("d1", "m1")
            assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
            assert "key" not in {
                row[1]
                for row in connection.execute("PRAGMA table_info(daemon_instances)")
            }
    before = _snapshot(path)
    db.dispose_all()
    db.get_sessionmaker(path)
    assert _snapshot(path) == before


@pytest.mark.parametrize("versioned", [False, True], ids=["bootstrap", "upgrade"])
def test_migration_failure_rolls_back_schema_data_and_version(
    tmp_path, monkeypatch, versioned
):
    path = tmp_path / "failure.db"
    _legacy(path)
    if versioned:
        from blade_agent.host._legacy_sqlite import legacy_sqlite_bootstrap

        with sa.create_engine(f"sqlite:///{path}").connect() as connection:
            connection.exec_driver_sql("BEGIN IMMEDIATE")
            legacy_sqlite_bootstrap(connection, "host")
            MigrationContext.configure(connection).stamp(
                __import__(
                    "alembic.script", fromlist=["ScriptDirectory"]
                ).ScriptDirectory.from_config(db._alembic_config(f"sqlite:///{path}")),
                "b3d6f9a2c514",
            )
            connection.commit()
    if not versioned:
        from datetime import datetime, timezone

        now = datetime.now(timezone.utc).isoformat()
        with sqlite3.connect(path) as connection:
            connection.execute("DROP INDEX uq_payloads_session_loop")
            connection.execute("UPDATE llm_payloads SET finished_at=?", (now,))
            connection.execute(
                "INSERT INTO llm_payloads(id,session_id,loop_name,seq,model,request_body_json,started_at,finished_at) VALUES('p2','s1','root',2,'model','{}',?,?)",
                (now, now),
            )
            connection.execute(
                "INSERT INTO payload_annotations SELECT 'a2','p2',session_id,message_index,anchor_text,anchor_offset,anchor_length,comment,created_at,updated_at FROM payload_annotations WHERE id='a1'"
            )
    before = _snapshot(path)
    real_create = db.create_engine

    def failing_engine(*args, **kwargs):
        engine = real_create(*args, **kwargs)

        @sa.event.listens_for(engine, "before_cursor_execute")
        def fail(connection, cursor, statement, parameters, context, executemany):
            if "alembic_version" in statement and statement.lstrip().startswith(
                ("INSERT INTO", "UPDATE")
            ):
                raise RuntimeError("injected migration failure")

        return engine

    monkeypatch.setattr(db, "create_engine", failing_engine)
    with pytest.raises(RuntimeError, match="injected migration failure"):
        db.get_sessionmaker(path)
    assert _snapshot(path) == before
    monkeypatch.setattr(db, "create_engine", real_create)
    db.get_sessionmaker(path)
    _assert_no_drift(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute(
            "SELECT comment FROM payload_annotations"
        ).fetchall() == [("user note",)]


@pytest.mark.process
def test_two_processes_serialize_timeout_fallback_and_stale_head_marker(tmp_path):
    path = tmp_path / "concurrent.db"
    _legacy(path)
    log = tmp_path / "bootstrap.jsonl"
    gate = tmp_path / "gate"
    code = r"""
import json,os,sys,time
from pathlib import Path
from blade_agent.host import db,worker_roles,_legacy_sqlite
path,log,gate=map(Path,sys.argv[1:])
worker_roles.is_primary_worker=lambda: False
original=worker_roles.prepare_once
worker_roles.prepare_once=lambda **kwargs: original(**{**kwargs,"wait_seconds":0})
bootstrap=_legacy_sqlite.legacy_sqlite_bootstrap
def tracked(conn,host_id):
    with log.open("a") as f: f.write(json.dumps({"pid":os.getpid()})+"\n")
    bootstrap(conn,host_id)
_legacy_sqlite.legacy_sqlite_bootstrap=tracked
deadline=time.monotonic()+5
while not gate.exists():
    if time.monotonic()>deadline: raise RuntimeError("gate timeout")
    time.sleep(.001)
db.get_sessionmaker(path)
with db.get_engine(path).connect() as conn:
    assert conn.exec_driver_sql("SELECT version_num FROM alembic_version").scalar()==db.sqlite_target_revision()
"""
    from blade_agent.host import worker_roles

    marker = worker_roles._marker_path(tmp_path, "sqlite-alembic-schema")
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_text(
        json.dumps(
            {
                "fingerprint": f"{path.resolve()}:old-head",
                "path": str(path),
                "key": "sqlite-alembic-schema",
            }
        )
    )
    children = [
        subprocess.Popen(
            [sys.executable, "-c", code, str(path), str(log), str(gate)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for _ in range(2)
    ]
    gate.touch()
    try:
        for child in children:
            stdout, stderr = child.communicate(timeout=15)
            assert child.returncode == 0, stdout + stderr
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
                child.wait()
    assert len(log.read_text().splitlines()) == 1
    _assert_no_drift(path)


def test_legacy_multiple_snapshots_backfill_usage_before_deduplication(tmp_path):
    from datetime import datetime, timezone, timedelta

    path = tmp_path / "snapshots.db"
    _legacy(path)
    now = datetime.now(timezone.utc).isoformat()
    with sqlite3.connect(path) as connection:
        connection.execute("DROP INDEX uq_payloads_session_loop")
        connection.execute(
            "UPDATE llm_payloads SET finished_at=?,prompt_tokens=11,completion_tokens=3",
            (now,),
        )
        for payload, session, loop, sequence in (
            ("p2", "s1", "root", 2),
            ("p3", "s1", "root", 2),
            ("p4", "s1", "child", 1),
            ("p5", "s2", "root", 1),
        ):
            connection.execute(
                "INSERT INTO llm_payloads(id,session_id,loop_name,seq,model,request_body_json,started_at,finished_at,prompt_tokens,completion_tokens) VALUES(?,?,?,?,?,'{}',?,?,11,3)",
                (payload, session, loop, sequence, "model", now, now),
            )
            connection.execute(
                "INSERT INTO payload_annotations(id,payload_id,session_id,anchor_text,anchor_offset,anchor_length,comment,created_at,updated_at) VALUES(?,?,?,'text',0,4,?,?,?)",
                (f"a{payload[1:]}", payload, session, f"note {payload}", now, now),
            )
        connection.execute(
            "INSERT INTO users(id,username,password_hash,created_at) VALUES('user','alice','hash',?)",
            (now,),
        )
        stale = (datetime.now(timezone.utc) - timedelta(days=60)).isoformat()
        for payload, session, sequence in (("p6", "s3", 1), ("p7", "s1", 0)):
            connection.execute(
                "INSERT INTO llm_payloads(id,session_id,loop_name,seq,model,request_body_json,started_at,finished_at,prompt_tokens,completion_tokens) VALUES(?,?,'root',?,'model','{}',?,?,11,3)",
                (payload, session, sequence, stale, stale),
            )
            connection.execute(
                "INSERT INTO payload_annotations(id,payload_id,session_id,anchor_text,anchor_offset,anchor_length,comment,created_at,updated_at) VALUES(?,?,?,'text',0,4,'outside retention',?,?)",
                (f"a{payload[1:]}", payload, session, stale, stale),
            )
    before = _snapshot(path)[1]
    engine_create = db.create_engine
    usage_verified = []

    def observed_engine(*args, **kwargs):
        engine = engine_create(*args, **kwargs)

        @sa.event.listens_for(engine, "before_cursor_execute")
        def observe(connection, cursor, statement, parameters, context, executemany):
            if statement.lstrip().startswith("DELETE FROM payload_annotations"):
                assert connection.exec_driver_sql(
                    "SELECT count(*),sum(prompt_tokens),sum(completion_tokens) FROM llm_call_metrics"
                ).one() == (5, 55, 15)
                assert (
                    connection.exec_driver_sql(
                        "SELECT count(*) FROM payload_annotations"
                    ).scalar()
                    == 7
                )
                usage_verified.append(True)

        return engine

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(db, "create_engine", observed_engine)
        db.get_sessionmaker(path)
    assert usage_verified == [True]
    after = _snapshot(path)[1]
    assert {row[0] for row in after["llm_payloads"]} == {"p3", "p4", "p5", "p6"}
    assert {row[0] for row in after["payload_annotations"]} == {"a3", "a4", "a5", "a6"}
    assert {row[0] for row in after["llm_call_metrics"]} == {
        "p1",
        "p2",
        "p3",
        "p4",
        "p5",
    }
    for table, rows in before.items():
        if table not in {"llm_payloads", "payload_annotations"}:
            assert len(after[table]) >= len(rows), table
    assert after["users"] == before["users"]
    _assert_no_drift(path)


@pytest.mark.parametrize(
    "problem",
    ["board-orphan", "payload-orphan", "duplicate-member", "retired-binding"],
    ids=["board-orphan", "payload-orphan", "duplicate-member", "retired-binding"],
)
def test_legacy_conflicts_keep_non_authorized_rows_and_report_count(tmp_path, problem):
    path = tmp_path / "conflict.db"
    _legacy(path)
    with sqlite3.connect(path) as connection:
        if problem == "board-orphan":
            connection.execute(
                "INSERT INTO agent_board_session(id,project_id,session_id,created_at) VALUES(9,999,'orphan','2026')"
            )
            table = "agent_board_session"
        elif problem == "payload-orphan":
            connection.execute("UPDATE payload_annotations SET payload_id='missing'")
            table = "payload_annotations"
        elif problem == "duplicate-member":
            connection.execute("DROP INDEX uq_chat_room_member_active_user")
            connection.execute("DROP INDEX uq_chat_room_member_active_name")
            for key in ("member1", "member2"):
                connection.execute(
                    "INSERT INTO chat_room_member(id,room_id,kind,user_id,display_name,added_by,joined_at) VALUES(?,'room','user','same','same','user','2026')",
                    (key,),
                )
            table = "chat_room_member"
        else:
            connection.execute(
                "CREATE TABLE prod_solution_agent_binding(id TEXT PRIMARY KEY,value TEXT)"
            )
            connection.execute(
                "INSERT INTO prod_solution_agent_binding VALUES('original','sensitive-value')"
            )
            table = "prod_solution_agent_binding"
    before = _snapshot(path)
    with pytest.raises(
        RuntimeError, match=rf"{table} has 1 conflicting rows"
    ) as failure:
        db.get_sessionmaker(path)
    assert "sensitive-value" not in str(failure.value)
    assert _snapshot(path) == before
    with sqlite3.connect(path) as connection:
        connection.execute(f"DELETE FROM {table}")
    db.get_sessionmaker(path)
    _assert_no_drift(path)


def test_startup_migration_loads_repo_dotenv_without_application_imports(tmp_path, monkeypatch):
    (tmp_path / ".env").write_text(
        "WORKSPACE_PATH=mounted%workspace\n"
        "BLADE_AGENT_DATABASE_URL=postgresql://not-used.invalid/db\n"
    )
    monkeypatch.delenv("WORKSPACE_PATH", raising=False)
    monkeypatch.setenv("BLADE_AGENT_DATABASE_URL", "")
    script = """
import sys
from pathlib import Path
from blade_agent.server import startup_paths

startup_paths.resolve_repo_root = lambda: Path(sys.argv[1])
startup_paths.migrate_database()
for name in sys.modules:
    assert name != "fastapi", name
    assert not name.startswith(("blade_agent.host.llm", "blade_agent.server.deps")), name
    assert "model_catalog" not in name, name
"""
    subprocess.run([sys.executable, "-c", script, str(tmp_path)], check=True, timeout=15)
    _assert_no_drift(tmp_path / "mounted%workspace" / ".sessions.db")


@pytest.mark.parametrize("worker_id", ["0", "1"])
def test_store_reuses_valid_marker_from_startup_migration(tmp_path, monkeypatch, worker_id):
    path = tmp_path / ".sessions.db"
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_WORKER_ID", "0")
    db.prepare_business_database(path)
    marker = tmp_path / ".blade" / "ready-sqlite-alembic-schema.json"
    before = marker.read_bytes()
    monkeypatch.setenv("BLADE_AGENT_WORKER_ID", worker_id)

    def unexpected_upgrade(*args):
        pytest.fail("store initialization reran Alembic")

    monkeypatch.setattr(command, "upgrade", unexpected_upgrade)
    db.get_sessionmaker(path)
    assert marker.read_bytes() == before


def test_restored_legacy_database_invalidates_current_ready_marker(
    tmp_path, monkeypatch
):
    from blade_agent.host import worker_roles

    path = tmp_path / "restored.db"
    db.get_sessionmaker(path)
    db.dispose_all()
    path.unlink()
    _legacy(path)
    monkeypatch.setattr(worker_roles, "is_primary_worker", lambda: False)
    original = worker_roles.prepare_once
    monkeypatch.setattr(
        worker_roles,
        "prepare_once",
        lambda **kwargs: original(**{**kwargs, "wait_seconds": 0}),
    )
    db.get_sessionmaker(path)
    _assert_no_drift(path)


@pytest.mark.parametrize("legacy", [False, True], ids=["empty", "legacy"])
def test_percent_path_prepares_and_reopens_without_drift(tmp_path, legacy):
    folder = tmp_path / "sales%2026"
    folder.mkdir()
    path = folder / "sessions.db"
    if legacy:
        _legacy(path)
    db.prepare_sqlite_schema(path)
    _assert_no_drift(path)
    before = _snapshot(path)
    db.dispose_all()
    db.prepare_sqlite_schema(path)
    assert _snapshot(path) == before


def test_percent_encoded_database_url_survives_both_config_paths(monkeypatch):
    url = "postgresql+psycopg://user:p%25ss@localhost/db%20name"
    assert db._alembic_config(url).get_main_option("sqlalchemy.url") == url
    captured = []
    monkeypatch.setattr(command, "upgrade", lambda cfg, revision: captured.append(cfg.get_main_option("sqlalchemy.url")))
    # Use the non-PG driver branch to inspect its config without opening a database.
    other_url = "dm+dmPython://user:p%25ss@localhost/db"
    db._run_alembic_upgrade(other_url)
    assert captured == [other_url]


@pytest.mark.parametrize("existing_rules", [False, True], ids=["missing-rules", "saved-rules"])
def test_single_process_legacy_upgrade_preserves_connector_rules_and_payloads(tmp_path, existing_rules):
    path = tmp_path / "legacy-rules.db"
    _legacy(path)
    with sqlite3.connect(path) as connection:
        if existing_rules:
            connection.execute(
                "INSERT INTO connector_rule_setting VALUES('org','user','connector','group','ask')"
            )
        else:
            connection.execute("DROP TABLE connector_rule_setting")
    db.get_sessionmaker(path)
    _assert_no_drift(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("SELECT version_num FROM alembic_version").fetchone() == (db.sqlite_target_revision(),)
        assert connection.execute("SELECT comment FROM payload_annotations").fetchall() == [("user note",)]
        assert connection.execute("SELECT id FROM llm_payloads").fetchall() == [("p1",)]
        assert connection.execute("SELECT value FROM connector_rule_setting").fetchall() == ([("ask",)] if existing_rules else [])
        assert [(row[1], row[5]) for row in connection.execute("PRAGMA table_info(connector_rule_setting)") if row[5]] == [
            ("org_id", 1), ("owner_id", 2), ("connector_id", 3), ("group_id", 4),
        ]
        with pytest.raises(sqlite3.IntegrityError):
            connection.execute("INSERT INTO connector_rule_setting VALUES('org','user','connector','invalid','invalid')")
        if existing_rules:
            with pytest.raises(sqlite3.IntegrityError):
                connection.execute("INSERT INTO connector_rule_setting VALUES('org','user','connector','group','off')")
    before = _snapshot(path)
    db.dispose_all()
    db.get_sessionmaker(path)
    assert _snapshot(path) == before, "reopening an upgraded database preserves rows and schema"


def test_prepare_sqlite_schema_reports_missing_columns(
    tmp_path, caplog: pytest.LogCaptureFixture
) -> None:
    """A table missing a required column must be reported on its own line.

    This is the failure shape that made every queued chat send fail with a
    generic "operation result unavailable" message while the only server-side
    trace was a schema-drift warning buried among legacy table differences.
    """
    import logging

    seeded = tmp_path / "seeded.db"
    db.prepare_sqlite_schema(seeded)

    drifted = tmp_path / "drifted.db"
    with sqlite3.connect(seeded) as source, sqlite3.connect(drifted) as target:
        source.backup(target)
    with sqlite3.connect(drifted) as connection:
        connection.execute("ALTER TABLE queued_chat_messages DROP COLUMN input_kind")
        connection.commit()
    db.dispose_all()

    with caplog.at_level(logging.ERROR, logger="blade_agent.host.db"):
        db.prepare_sqlite_schema(drifted)

    errors = [record.getMessage() for record in caplog.records if record.levelno >= logging.ERROR]
    assert any(
        "queued_chat_messages.input_kind" in message for message in errors
    ), errors


def test_missing_columns_ignores_legacy_differences() -> None:
    """Only columns the models need are reported; other drift stays in the warning."""
    differences = [
        (
            "add_column",
            None,
            "queued_chat_messages",
            sa.Column("input_kind", sa.Text, nullable=True),
        ),
        ("remove_table", sa.Table("software_factory_v2_task", sa.MetaData())),
        [("modify_nullable", None, "sessions", "id", {}, True, False)],
        ("add_column", None, "other_table", sa.Column("created_at", sa.Text)),
    ]

    assert db._missing_columns(differences) == [
        "other_table.created_at",
        "queued_chat_messages.input_kind",
    ]
