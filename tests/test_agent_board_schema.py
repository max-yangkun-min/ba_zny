from __future__ import annotations

import importlib.util
import sqlite3
from pathlib import Path

import pytest
import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError

from blade_agent.host.agent_board import AgentBoardStore
from blade_agent.host.agent_board.models import (
    AgentBoardTaskRunState,
    AgentBoardTaskStatus,
)


def test_agent_board_schema_does_not_rename_legacy_tables(tmp_path: Path) -> None:
    """旧表 software_factory_v2_* 保持不动，新表 agent_board_* 独立创建。"""
    db_path = tmp_path / "sessions.db"
    legacy_prefix = "software_" + "factory_v2"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            f"""
            CREATE TABLE {legacy_prefix}_project (
                id            INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id       TEXT NOT NULL,
                name          TEXT NOT NULL,
                description   TEXT NOT NULL DEFAULT '',
                workspace_path      TEXT NOT NULL DEFAULT '',
                create_mode   TEXT NOT NULL DEFAULT 'blank',
                source_repo   TEXT NOT NULL DEFAULT '',
                status        TEXT NOT NULL DEFAULT 'pending',
                created_at    TEXT NOT NULL,
                updated_at    TEXT NOT NULL
            )
            """
        )
        conn.execute(
            f"""
            INSERT INTO {legacy_prefix}_project
                (user_id, name, description, workspace_path, create_mode, source_repo, status, created_at, updated_at)
            VALUES ('u1', 'Legacy board', '', '', 'blank', '', 'pending', '2026-01-01', '2026-01-01')
            """
        )
        conn.commit()
    finally:
        conn.close()

    AgentBoardStore(db_path)

    conn = sqlite3.connect(db_path)
    try:
        table_names = {
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            ).fetchall()
        }
    finally:
        conn.close()
    assert "agent_board_project" in table_names
    assert "agent_board_task_run" in table_names
    assert f"{legacy_prefix}_project" in table_names


def test_port_lease_migration_keeps_ownership_of_running_apps(tmp_path: Path) -> None:
    """老库升级不能丢端口归属——正在跑的应用会因此换端口。"""
    db_path = tmp_path / "sessions.db"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            """
            CREATE TABLE app_dev_port_lease (
                id              INTEGER PRIMARY KEY AUTOINCREMENT,
                host_id         TEXT NOT NULL,
                scope_kind      TEXT NOT NULL,
                scope_id        TEXT NOT NULL,
                runtime_user_id TEXT NOT NULL,
                service_name    TEXT NOT NULL,
                host_port       INTEGER NOT NULL,
                preview_path    TEXT,
                acquired_at     TEXT NOT NULL,
                created_at      TEXT NOT NULL,
                updated_at      TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            INSERT INTO app_dev_port_lease
                (host_id, scope_kind, scope_id, runtime_user_id, service_name,
                 host_port, preview_path, acquired_at, created_at, updated_at)
            VALUES
                ('host-1', 'project', '7', 'u1', 'frontend', 21123, '/app',
                 '2026-01-01', '2026-01-01', '2026-01-01'),
                ('host-1', 'project', '7', 'u1', 'backend', 21125, NULL,
                 '2026-01-01', '2026-01-01', '2026-01-01'),
                ('host-1', 'session', 's-9', 'u1', 'frontend', 21127, NULL,
                 '2026-01-01', '2026-01-01', '2026-01-01')
            """
        )
        conn.commit()
    finally:
        conn.close()

    store = AgentBoardStore(db_path)

    leases = store.list_port_leases(host_id="host-1", runtime_user_id="u1")
    # 一个项目的多个服务各留一条，不合并；草稿会话的归属也保持不变。
    assert [
        (item.scope_kind, item.scope_id, item.host_port, item.last_command)
        for item in leases
    ] == [
        ("project", "7", 21123, "frontend"),
        ("project", "7", 21125, "backend"),
        ("session", "s-9", 21127, "frontend"),
    ]
    assert leases[0].preview_path == "/app"
    # 迁移会回填 last_active_at：存量租约的 acquired_at 可能是几周前，不回填的话
    # 升级后第一次申请端口就会把这个用户其它应用的端口全部收走。
    assert all(item.last_active_at is not None for item in leases)


def test_flexible_workspace_migration_backfills_v1035_sessions(
    tmp_path: Path,
) -> None:
    migration_path = (
        Path(__file__).parents[1]
        / "server"
        / "alembic"
        / "versions"
        / "d3e4f5a6b7c8_flexible_workspace_paths.py"
    )
    spec = importlib.util.spec_from_file_location(
        "flexible_workspace_paths_migration",
        migration_path,
    )
    assert spec is not None and spec.loader is not None
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)

    engine = sa.create_engine(f"sqlite:///{tmp_path / 'migration.db'}")
    with engine.begin() as connection:
        connection.exec_driver_sql(
            "CREATE TABLE sessions ("
            "id TEXT PRIMARY KEY, user_id TEXT, workspace_path TEXT)"
        )
        connection.exec_driver_sql(
            "INSERT INTO sessions (id, user_id) VALUES "
            "('project-session', 'user-1'), "
            "('anonymous', NULL), "
            "('blank-user', '  ')"
        )

        migration._backfill_legacy_session_workspaces(connection)

        rows = dict(
            connection.exec_driver_sql(
                "SELECT id, workspace_path FROM sessions"
            ).fetchall()
        )

    assert rows == {
        "project-session": "/root/智能助手工作空间/project-session",
        "anonymous": None,
        "blank-user": None,
    }


def test_agent_board_task_run_schema_links_projection_and_events(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "sessions.db"
    AgentBoardStore(db_path)

    conn = sqlite3.connect(db_path)
    try:
        task_columns = {
            row[1]
            for row in conn.execute("PRAGMA table_info(agent_board_task)").fetchall()
        }
        event_columns = {
            row[1]
            for row in conn.execute(
                "PRAGMA table_info(agent_board_task_event)"
            ).fetchall()
        }
        run_columns = {
            row[1]
            for row in conn.execute(
                "PRAGMA table_info(agent_board_task_run)"
            ).fetchall()
        }
    finally:
        conn.close()

    assert "active_run_id" in task_columns
    assert "run_id" in event_columns
    assert {
        "task_id",
        "generation",
        "state",
        "instruction",
        "session_id",
        "execution_json",
    } <= run_columns


@pytest.mark.parametrize(
    "legacy", [False, True], ids=["current", "before-workspace-key"]
)
def test_project_workspace_identity_is_database_unique(
    tmp_path: Path, legacy: bool
) -> None:
    db_path = tmp_path / "sessions.db"
    if legacy:
        from blade_agent.host import db

        with db.get_engine(db_path).begin() as connection:
            connection.exec_driver_sql("DROP TABLE alembic_version")
            connection.exec_driver_sql("DROP INDEX uq_agent_board_project_workspace")
            connection.exec_driver_sql(
                "ALTER TABLE agent_board_project DROP COLUMN workspace_key"
            )
            connection.exec_driver_sql(
                "INSERT INTO agent_board_project(user_id,name,workspace_path,created_at,updated_at) VALUES('old','A','/a','2026','2026'),('old','B','/b','2026','2026')"
            )
        db.dispose_all()
    first_store = AgentBoardStore(db_path)
    second_store = AgentBoardStore(db_path)
    first_store.create(
        user_id="u1",
        name="Portal",
        description="",
        workspace_path="/root/projects/portal",
        create_mode="local",
        runtime_type="sandbox",
    )

    with pytest.raises(IntegrityError):
        second_store.create(
            user_id="u1",
            name="Duplicate",
            description="",
            workspace_path="/root/projects/portal",
            create_mode="local",
            runtime_type="sandbox",
        )

    daemon_project = second_store.create(
        user_id="u1",
        name="Desktop Portal",
        description="",
        workspace_path="/root/projects/portal",
        create_mode="local",
        runtime_type="daemon",
        daemon_id="desktop-a",
    )
    assert daemon_project.id > 0


def test_workspace_key_migration_backfills_projects_without_runtime_rows(
    tmp_path: Path,
) -> None:
    migration_path = (
        Path(__file__).parents[1]
        / "server"
        / "alembic"
        / "versions"
        / "f8b9c0d1e2f3_project_workspace_uniqueness.py"
    )
    spec = importlib.util.spec_from_file_location(
        "project_workspace_uniqueness_migration",
        migration_path,
    )
    assert spec is not None and spec.loader is not None
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)

    engine = sa.create_engine(f"sqlite:///{tmp_path / 'migration.db'}")
    with engine.begin() as connection:
        connection.exec_driver_sql(
            "CREATE TABLE agent_board_project ("
            "id INTEGER PRIMARY KEY, workspace_path TEXT NOT NULL, "
            "created_at TEXT NOT NULL, workspace_key TEXT)"
        )
        connection.exec_driver_sql(
            "CREATE TABLE agent_board_project_runtime ("
            "project_id INTEGER PRIMARY KEY, runtime_type TEXT NOT NULL, "
            "daemon_id TEXT, bound_at TEXT NOT NULL)"
        )
        connection.exec_driver_sql(
            "CREATE TABLE agent_board_session ("
            "id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, "
            "session_id TEXT NOT NULL, created_at TEXT NOT NULL)"
        )
        connection.exec_driver_sql(
            "CREATE TABLE session_runtime ("
            "session_id TEXT PRIMARY KEY, runtime_type TEXT NOT NULL, "
            "daemon_id TEXT)"
        )
        connection.exec_driver_sql(
            "INSERT INTO agent_board_project "
            "(id, workspace_path, created_at) VALUES "
            "(1, '/projects/desktop', '2026-07-23T00:00:00Z'), "
            "(2, '/projects/sandbox', '2026-07-23T00:00:01Z')"
        )
        connection.exec_driver_sql(
            "INSERT INTO agent_board_session "
            "(id, project_id, session_id, created_at) VALUES "
            "(1, 1, 'desktop-session', '2026-07-23T00:00:00Z')"
        )
        connection.exec_driver_sql(
            "INSERT INTO session_runtime "
            "(session_id, runtime_type, daemon_id) VALUES "
            "('desktop-session', 'daemon', 'desktop-a')"
        )

        migration._backfill_runtime_bindings(connection)
        migration._backfill_workspace_keys(connection)

        runtimes = connection.execute(
            sa.text(
                "SELECT project_id, runtime_type, daemon_id "
                "FROM agent_board_project_runtime ORDER BY project_id"
            )
        ).all()
        keys = connection.execute(
            sa.text("SELECT id, workspace_key FROM agent_board_project ORDER BY id")
        ).all()

    assert runtimes == [
        (1, "daemon", "desktop-a"),
        (2, "sandbox", None),
    ]
    assert keys == [
        (1, '["daemon:desktop-a","/projects/desktop"]'),
        (2, '["sandbox","/projects/sandbox"]'),
    ]


def test_board_session_link_backfill_recovers_task_and_origin(
    tmp_path: Path,
) -> None:
    """老库里的看板会话没有这两列，升级时要从任务和运行记录倒推回来。

    任务上只留得住最新一次运行的会话，所以历史会话必须走运行记录那一路；
    两头都查不到的（被人工接管替换掉的）保持空值，表现和升级前一样。
    """
    db_path = tmp_path / "sessions.db"
    store = AgentBoardStore(db_path)
    project = store.create(
        user_id="u1",
        name="Backfill",
        description="",
        workspace_path="/root/backfill",
        create_mode="blank",
    )
    task = store.create_task(
        project.id,
        title="做一版",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="agent",
        assignee_name="default",
        origin_session_id="origin-chat",
    )
    first = store.create_task_run(task.id, project.id)
    assert first is not None
    assert store.claim_task_run(first.id) is not None
    assert store.bind_task_run_session(first.id, session_id="run-1-session")
    assert store.mark_task_run_running(first.id) is not None
    assert store.finish_task_run(first.id, state=AgentBoardTaskRunState.SUCCEEDED)
    second = store.create_task_run(task.id, project.id, instruction="返工")
    assert second is not None
    assert store.claim_task_run(second.id) is not None
    assert store.bind_task_run_session(second.id, session_id="run-2-session")

    for session_id in ("run-1-session", "run-2-session", "plain-chat"):
        store.add_session(
            project_id=project.id,
            session_id=session_id,
            session_type=(
                "coding" if session_id == "plain-chat" else "agent_board_task"
            ),
            label=session_id,
            solution_id="app-dev",
            biz_role_id="default",
        )

    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "UPDATE agent_board_session "
            "SET board_task_id = NULL, board_task_origin_session_id = NULL"
        )
        conn.commit()
    finally:
        conn.close()

    engine = sa.create_engine(f"sqlite:///{db_path}")
    with engine.begin() as connection:
        __import__(
            "blade_agent.host._legacy_sqlite",
            fromlist=["_backfill_board_session_links"],
        )._backfill_board_session_links(connection)
        rows = {
            row[0]: (row[1], row[2])
            for row in connection.exec_driver_sql(
                "SELECT session_id, board_task_id, "
                "board_task_origin_session_id FROM agent_board_session"
            ).fetchall()
        }

    # 最新一次运行的会话从任务这头就能查到，历史会话只能靠运行记录
    assert rows["run-2-session"] == (task.id, "origin-chat")
    assert rows["run-1-session"] == (task.id, "origin-chat")
    assert rows["plain-chat"] == (None, None)
