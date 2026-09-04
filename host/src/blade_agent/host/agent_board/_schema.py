"""Local SQLite schema repairs for Agent Board development databases."""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path

from .. import db


def ensure_sqlite_legacy_columns(db_path: Path) -> None:
    engine = db.get_engine(db_path)
    with engine.begin() as conn:
        task_event_columns = {
            row[1]
            for row in conn.exec_driver_sql(
                "PRAGMA table_info(agent_board_task_event)"
            )
        }
        if "actor" not in task_event_columns:
            conn.exec_driver_sql(
                "ALTER TABLE agent_board_task_event "
                "ADD COLUMN actor TEXT NOT NULL DEFAULT 'agent'"
            )
        conn.exec_driver_sql(
            "UPDATE agent_board_task_event "
            "SET actor='user' WHERE kind='user_comment'"
        )

        task_columns = {
            row[1]
            for row in conn.exec_driver_sql(
                "PRAGMA table_info(agent_board_task)"
            )
        }
        additions = (
            ("description", "TEXT NOT NULL DEFAULT ''"),
            ("origin_session_id", "TEXT DEFAULT NULL"),
            ("execution_json", "TEXT NOT NULL DEFAULT '{}'"),
            ("active_run_id", "INTEGER DEFAULT NULL"),
            ("assignee_user_id", "TEXT DEFAULT NULL"),
        )
        for name, definition in additions:
            if name not in task_columns:
                conn.exec_driver_sql(
                    f"ALTER TABLE agent_board_task "
                    f"ADD COLUMN {name} {definition}"
                )
        if "run_id" not in task_event_columns:
            conn.exec_driver_sql(
                "ALTER TABLE agent_board_task_event "
                "ADD COLUMN run_id INTEGER DEFAULT NULL"
            )

        session_columns = {
            row[1]
            for row in conn.exec_driver_sql(
                "PRAGMA table_info(agent_board_session)"
            )
        }
        session_additions = (
            ("board_task_id", "INTEGER DEFAULT NULL"),
            ("board_task_origin_session_id", "TEXT DEFAULT NULL"),
        )
        added_session_columns = False
        for name, definition in session_additions:
            if name not in session_columns:
                conn.exec_driver_sql(
                    f"ALTER TABLE agent_board_session "
                    f"ADD COLUMN {name} {definition}"
                )
                added_session_columns = True
        if added_session_columns:
            _backfill_board_session_links(conn)

        project_columns = {
            row[1]
            for row in conn.exec_driver_sql(
                "PRAGMA table_info(agent_board_project)"
            )
        }
        if (
            "workspace_path" not in project_columns
            and "dir_path" in project_columns
        ):
            conn.exec_driver_sql(
                "ALTER TABLE agent_board_project "
                "RENAME COLUMN dir_path TO workspace_path"
            )
            project_columns.remove("dir_path")
            project_columns.add("workspace_path")
        if "is_favorite" not in project_columns:
            conn.exec_driver_sql(
                "ALTER TABLE agent_board_project "
                "ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0"
            )
        if "workspace_key" not in project_columns:
            conn.exec_driver_sql(
                "ALTER TABLE agent_board_project "
                "ADD COLUMN workspace_key TEXT NOT NULL DEFAULT ''"
            )
        if "owner_session_id" not in project_columns:
            conn.exec_driver_sql(
                "ALTER TABLE agent_board_project "
                "ADD COLUMN owner_session_id TEXT DEFAULT NULL"
            )
        conn.exec_driver_sql(
            "CREATE UNIQUE INDEX IF NOT EXISTS "
            "uq_agent_board_project_owner_session "
            "ON agent_board_project (owner_session_id)"
        )

        port_lease_columns = {
            row[1]
            for row in conn.exec_driver_sql(
                "PRAGMA table_info(app_dev_port_lease)"
            )
        }
        if port_lease_columns and "last_active_at" not in port_lease_columns:
            conn.exec_driver_sql(
                "ALTER TABLE app_dev_port_lease "
                "ADD COLUMN last_active_at TEXT DEFAULT NULL"
            )
        if port_lease_columns and "last_command" not in port_lease_columns:
            conn.exec_driver_sql(
                "ALTER TABLE app_dev_port_lease "
                "ADD COLUMN last_command TEXT DEFAULT NULL"
            )
        if "service_name" in port_lease_columns:
            _drop_port_lease_service_name(conn)


# 老库里的看板会话没有这两列，只能从任务和运行记录倒推一次。任务这头只留得住
# 最新一次运行的会话，历史会话得靠运行记录；被人工接管替换掉的会话两头都查不到，
# 保持空值，表现和加这个字段之前一样。
BOARD_SESSION_BACKFILL_FROM_TASK = """
UPDATE agent_board_session
SET board_task_id = (
        SELECT t.id FROM agent_board_task t
        WHERE t.session_id = agent_board_session.session_id
        ORDER BY t.id DESC LIMIT 1
    ),
    board_task_origin_session_id = (
        SELECT t.origin_session_id FROM agent_board_task t
        WHERE t.session_id = agent_board_session.session_id
        ORDER BY t.id DESC LIMIT 1
    )
WHERE board_task_id IS NULL
  AND EXISTS (
        SELECT 1 FROM agent_board_task t
        WHERE t.session_id = agent_board_session.session_id
  )
"""

BOARD_SESSION_BACKFILL_FROM_RUN = """
UPDATE agent_board_session
SET board_task_id = (
        SELECT r.task_id FROM agent_board_task_run r
        WHERE r.session_id = agent_board_session.session_id
        ORDER BY r.id DESC LIMIT 1
    ),
    board_task_origin_session_id = (
        SELECT r.origin_session_id FROM agent_board_task_run r
        WHERE r.session_id = agent_board_session.session_id
        ORDER BY r.id DESC LIMIT 1
    )
WHERE board_task_id IS NULL
  AND EXISTS (
        SELECT 1 FROM agent_board_task_run r
        WHERE r.session_id = agent_board_session.session_id
  )
"""


def _backfill_board_session_links(conn) -> None:  # noqa: ANN001
    conn.exec_driver_sql(BOARD_SESSION_BACKFILL_FROM_TASK)
    has_runs = conn.exec_driver_sql(
        "SELECT name FROM sqlite_master "
        "WHERE type='table' AND name='agent_board_task_run'"
    ).first()
    if has_runs:
        conn.exec_driver_sql(BOARD_SESSION_BACKFILL_FROM_RUN)


# 服务名在唯一约束里，SQLite 的 DROP COLUMN 删不掉，只能整表重建。名字先迁进
# last_command，这样升级后端口现状仍然说得出这个端口以前跑的是什么。
_PORT_LEASE_TABLE_DDL = """
CREATE TABLE app_dev_port_lease_new (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    host_id         TEXT NOT NULL,
    scope_kind      TEXT NOT NULL,
    scope_id        TEXT NOT NULL,
    runtime_user_id TEXT NOT NULL,
    host_port       INTEGER NOT NULL,
    preview_path    TEXT,
    acquired_at     TEXT NOT NULL,
    last_active_at  TEXT,
    last_command    TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    CONSTRAINT uq_app_dev_port_lease_port
        UNIQUE (host_id, runtime_user_id, host_port)
)
"""

_PORT_LEASE_COPY_COLUMNS = (
    "id",
    "host_id",
    "scope_kind",
    "scope_id",
    "runtime_user_id",
    "host_port",
    "preview_path",
    "acquired_at",
    "last_active_at",
    "last_command",
    "created_at",
    "updated_at",
)


def _drop_port_lease_service_name(conn) -> None:  # noqa: ANN001
    conn.exec_driver_sql(
        "UPDATE app_dev_port_lease SET last_command = service_name "
        "WHERE last_command IS NULL"
    )
    # 存量租约的 last_active_at 是空的，判定「上次见它还活着」会回退到 acquired_at，
    # 那可能是几周前。升级换镜像会重启沙盒、停掉所有服务，于是升级后第一次申请端口
    # 就会把这个用户其它应用的端口全部收走。回填成当前时间给它们一个完整周期。
    conn.exec_driver_sql(
        "UPDATE app_dev_port_lease SET last_active_at = ? WHERE last_active_at IS NULL",
        (datetime.now(timezone.utc).isoformat(),),
    )
    columns = ", ".join(_PORT_LEASE_COPY_COLUMNS)
    conn.exec_driver_sql(_PORT_LEASE_TABLE_DDL)
    conn.exec_driver_sql(
        f"INSERT INTO app_dev_port_lease_new ({columns}) "
        f"SELECT {columns} FROM app_dev_port_lease"
    )
    conn.exec_driver_sql("DROP TABLE app_dev_port_lease")
    conn.exec_driver_sql(
        "ALTER TABLE app_dev_port_lease_new RENAME TO app_dev_port_lease"
    )
    conn.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS idx_app_dev_port_lease_scope "
        "ON app_dev_port_lease (scope_kind, scope_id, runtime_user_id)"
    )
