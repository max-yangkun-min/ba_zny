"""Frozen pre-Alembic SQLite bootstrap (b3d6f9a2c514).

Only called for databases without alembic_version, inside the migration transaction.
Do not extend this compatibility snapshot: add new schema changes in Alembic.
"""

from __future__ import annotations
import json
import logging
from datetime import datetime, timezone, timedelta
import sqlalchemy as sa
from sqlalchemy.dialects.sqlite import dialect
from typing import cast
from . import db_models
from .container_paths import WORKSPACE_PARENT_PATH
from .sessions._index_serialization import extract_task_ids as _extract_task_ids

logger = logging.getLogger(__name__)


def _base_schema(conn: sa.Connection, host_id: str) -> None:
    columns = {
        str(row[1])
        for row in conn.exec_driver_sql("PRAGMA table_info(session_runtime)").fetchall()
    }
    for column in ("agent_runtime_id", "provider_thread_id"):
        if column not in columns:
            conn.exec_driver_sql(
                f"ALTER TABLE session_runtime ADD COLUMN {column} TEXT"
            )
    for column, declaration in (
        ("runtime_generation", "INTEGER NOT NULL DEFAULT 1"),
        ("runtime_state", "TEXT NOT NULL DEFAULT 'active'"),
    ):
        if column not in columns:
            conn.exec_driver_sql(
                f"ALTER TABLE session_runtime ADD COLUMN {column} {declaration}"
            )
    market_version_columns = {
        str(row[1])
        for row in conn.exec_driver_sql(
            "PRAGMA table_info(agent_board_project_market_version)"
        ).fetchall()
    }
    for column, declaration in (
        ("listing_id", "TEXT"),
        ("pending_version", "INTEGER"),
        ("pending_token", "TEXT"),
        ("pending_started_at", "TEXT"),
    ):
        if market_version_columns and column not in market_version_columns:
            conn.exec_driver_sql(
                f"ALTER TABLE agent_board_project_market_version ADD COLUMN {column} {declaration}"
            )
    session_columns = {
        str(row[1])
        for row in conn.exec_driver_sql("PRAGMA table_info(sessions)").fetchall()
    }
    for column in ("ba_version", "sandbox_version"):
        if column not in session_columns:
            conn.exec_driver_sql(f"ALTER TABLE sessions ADD COLUMN {column} TEXT")
    if {"user_id", "updated_at"}.issubset(session_columns):
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS idx_sessions_user_updated ON sessions (user_id, updated_at)"
        )
    if {"status", "updated_at"}.issubset(session_columns):
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS idx_sessions_status_updated ON sessions (status, updated_at)"
        )
    ops_batch_columns = {
        str(row[1])
        for row in conn.exec_driver_sql("PRAGMA table_info(ops_batch)").fetchall()
    }
    for column in ("analysis_start", "analysis_end"):
        if column not in ops_batch_columns:
            conn.exec_driver_sql(f"ALTER TABLE ops_batch ADD COLUMN {column} TEXT")
    room_message_columns = {
        str(row[1])
        for row in conn.exec_driver_sql(
            "PRAGMA table_info(chat_room_message)"
        ).fetchall()
    }
    if room_message_columns and "attachments_json" not in room_message_columns:
        conn.exec_driver_sql(
            "ALTER TABLE chat_room_message ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'"
        )
    member_columns = {
        str(row[1])
        for row in conn.exec_driver_sql(
            "PRAGMA table_info(chat_room_member)"
        ).fetchall()
    }
    for column in ("icon", "source_name"):
        if member_columns and column not in member_columns:
            conn.exec_driver_sql(
                f"ALTER TABLE chat_room_member ADD COLUMN {column} TEXT NOT NULL DEFAULT ''"
            )
    room_columns = {
        str(row[1])
        for row in conn.exec_driver_sql("PRAGMA table_info(chat_room)").fetchall()
    }
    for column in ("stage_file", "stage_holder_member_id", "stage_since"):
        if room_columns and column not in room_columns:
            conn.exec_driver_sql(
                f"ALTER TABLE chat_room ADD COLUMN {column} TEXT NOT NULL DEFAULT ''"
            )
    if room_columns and "agent_turn_limit" not in room_columns:
        conn.exec_driver_sql(
            "ALTER TABLE chat_room ADD COLUMN agent_turn_limit INTEGER NOT NULL DEFAULT 20"
        )
    member_indexes = {
        str(row[1])
        for row in conn.exec_driver_sql(
            "PRAGMA index_list(chat_room_member)"
        ).fetchall()
    }
    if member_indexes:
        _reject_rows(
            conn,
            "chat_room_member",
            "kind = 'user' AND removed_at IS NULL AND id NOT IN (  SELECT keep.id FROM (    SELECT id, ROW_NUMBER() OVER (      PARTITION BY room_id, user_id ORDER BY joined_at, id    ) AS rn FROM chat_room_member    WHERE kind = 'user' AND removed_at IS NULL  ) AS keep WHERE keep.rn = 1)",
        )
        _reject_rows(
            conn,
            "chat_room_member",
            "removed_at IS NULL AND id NOT IN (  SELECT keep.id FROM (    SELECT id, ROW_NUMBER() OVER (      PARTITION BY room_id, display_name ORDER BY joined_at, id    ) AS rn FROM chat_room_member    WHERE removed_at IS NULL  ) AS keep WHERE keep.rn = 1)",
        )
        if "uq_chat_room_member_active_user" not in member_indexes:
            conn.exec_driver_sql(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_chat_room_member_active_user ON chat_room_member (room_id, user_id) WHERE removed_at IS NULL AND kind = 'user'"
            )
        if "uq_chat_room_member_active_name" not in member_indexes:
            conn.exec_driver_sql(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_chat_room_member_active_name ON chat_room_member (room_id, display_name) WHERE removed_at IS NULL"
            )


def _cleanup_orphans(conn: sa.Connection, host_id: str) -> None:
    for child, fk_col, parent, parent_pk, action in _SQLITE_FK_ORPHAN_CLEANUPS:
        if action == "delete":
            _reject_rows(
                conn,
                child,
                f"{fk_col} IS NOT NULL AND {fk_col} NOT IN (SELECT {parent_pk} FROM {parent})",
            )
            continue
        else:
            result = conn.exec_driver_sql(
                f"UPDATE {child} SET {fk_col} = NULL WHERE {fk_col} IS NOT NULL AND {fk_col} NOT IN (SELECT {parent_pk} FROM {parent})"
            )
        if result.rowcount:
            logger.info(
                "sqlite FK 孤儿清理: %s.%s -> %s.%s 处理 %d 行 (%s)",
                child,
                fk_col,
                parent,
                parent_pk,
                result.rowcount,
                action,
            )


def _memory(conn: sa.Connection, host_id: str) -> None:
    cols = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(memories)")}
    for name, decl in (
        ("skill_name", "TEXT"),
        ("last_hit_at", "TEXT"),
        ("updated_at", "TEXT"),
        ("disabled", "INTEGER DEFAULT 0"),
        ("record_type", "TEXT DEFAULT 'memory'"),
        ("scope", "TEXT"),
        ("owner", "TEXT"),
        ("topic", "TEXT"),
        ("mem0_id", "TEXT"),
        ("superseded_by", "INTEGER"),
        ("write_reason", "TEXT"),
    ):
        if name not in cols:
            conn.exec_driver_sql(f"ALTER TABLE memories ADD COLUMN {name} {decl}")
    needs_backfill = conn.exec_driver_sql(
        "SELECT COUNT(*) FROM memories WHERE record_type IS NULL OR scope IS NULL OR owner IS NULL"
    ).fetchone()
    if needs_backfill is not None and int(needs_backfill[0]) > 0:
        conn.exec_driver_sql(
            "\n                    UPDATE memories\n                    SET\n                        record_type = CASE\n                            WHEN skill_name IS NOT NULL THEN 'skill_comment'\n                            ELSE COALESCE(record_type, 'memory')\n                        END,\n                        scope = CASE\n                            WHEN skill_name IS NOT NULL THEN 'skill_comment'\n                            ELSE COALESCE(scope, 'user')\n                        END,\n                        owner = CASE\n                            WHEN skill_name IS NOT NULL THEN COALESCE(owner, skill_name)\n                            ELSE COALESCE(owner, user_id, '')\n                        END\n                    WHERE record_type IS NULL OR scope IS NULL OR owner IS NULL\n                    "
        )


def _biz_role(conn: sa.Connection, host_id: str) -> None:
    cols = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(agent_biz_role)")}
    for name, decl in (
        ("runtime_provider", "TEXT NOT NULL DEFAULT ''"),
        ("icon", "TEXT NOT NULL DEFAULT ''"),
        ("instantiated", "INTEGER NOT NULL DEFAULT 0"),
        ("instantiated_agent_id", "TEXT"),
        ("instantiated_at", "TEXT"),
        ("instantiate_error", "TEXT"),
    ):
        if name not in cols:
            conn.exec_driver_sql(f"ALTER TABLE agent_biz_role ADD COLUMN {name} {decl}")


def _board(conn: sa.Connection, host_id: str) -> None:
    task_event_columns = {
        row[1]
        for row in conn.exec_driver_sql("PRAGMA table_info(agent_board_task_event)")
    }
    if "actor" not in task_event_columns:
        conn.exec_driver_sql(
            "ALTER TABLE agent_board_task_event ADD COLUMN actor TEXT NOT NULL DEFAULT 'agent'"
        )
    conn.exec_driver_sql(
        "UPDATE agent_board_task_event SET actor='user' WHERE kind='user_comment' AND actor <> 'user'"
    )
    task_columns = {
        row[1] for row in conn.exec_driver_sql("PRAGMA table_info(agent_board_task)")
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
                f"ALTER TABLE agent_board_task ADD COLUMN {name} {definition}"
            )
    if "run_id" not in task_event_columns:
        conn.exec_driver_sql(
            "ALTER TABLE agent_board_task_event ADD COLUMN run_id INTEGER DEFAULT NULL"
        )
    session_columns = {
        row[1] for row in conn.exec_driver_sql("PRAGMA table_info(agent_board_session)")
    }
    session_additions = (
        ("board_task_id", "INTEGER DEFAULT NULL"),
        ("board_task_origin_session_id", "TEXT DEFAULT NULL"),
    )
    added_session_columns = False
    for name, definition in session_additions:
        if name not in session_columns:
            conn.exec_driver_sql(
                f"ALTER TABLE agent_board_session ADD COLUMN {name} {definition}"
            )
            added_session_columns = True
    if added_session_columns:
        _backfill_board_session_links(conn)
    project_columns = {
        row[1] for row in conn.exec_driver_sql("PRAGMA table_info(agent_board_project)")
    }
    if "workspace_path" not in project_columns and "dir_path" in project_columns:
        conn.exec_driver_sql(
            "ALTER TABLE agent_board_project RENAME COLUMN dir_path TO workspace_path"
        )
        project_columns.remove("dir_path")
        project_columns.add("workspace_path")
    if "is_favorite" not in project_columns:
        conn.exec_driver_sql(
            "ALTER TABLE agent_board_project ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0"
        )
    if "workspace_key" not in project_columns:
        conn.exec_driver_sql(
            "ALTER TABLE agent_board_project ADD COLUMN workspace_key TEXT NOT NULL DEFAULT ''"
        )
    if "owner_session_id" not in project_columns:
        conn.exec_driver_sql(
            "ALTER TABLE agent_board_project ADD COLUMN owner_session_id TEXT DEFAULT NULL"
        )
    conn.exec_driver_sql(
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_board_project_owner_session ON agent_board_project (owner_session_id)"
    )
    port_lease_columns = {
        row[1] for row in conn.exec_driver_sql("PRAGMA table_info(app_dev_port_lease)")
    }
    if port_lease_columns and "last_active_at" not in port_lease_columns:
        conn.exec_driver_sql(
            "ALTER TABLE app_dev_port_lease ADD COLUMN last_active_at TEXT DEFAULT NULL"
        )
    if port_lease_columns and "last_command" not in port_lease_columns:
        conn.exec_driver_sql(
            "ALTER TABLE app_dev_port_lease ADD COLUMN last_command TEXT DEFAULT NULL"
        )
    if "service_name" in port_lease_columns:
        _drop_port_lease_service_name(conn)

    _workspace_uniqueness(conn)


def _workspace_uniqueness(conn: sa.Connection) -> None:
    indexes = {
        row[1] for row in conn.exec_driver_sql("PRAGMA index_list(agent_board_project)")
    }
    if "uq_agent_board_project_workspace" in indexes:
        return
    conn.exec_driver_sql("""
        INSERT INTO agent_board_project_runtime(project_id,runtime_type,daemon_id,bound_at)
        SELECT p.id,COALESCE(sr.runtime_type,'sandbox'),sr.daemon_id,p.created_at
        FROM agent_board_project p
        LEFT JOIN agent_board_session bs ON bs.id=(
            SELECT id FROM agent_board_session WHERE project_id=p.id
            ORDER BY created_at,id LIMIT 1
        )
        LEFT JOIN session_runtime sr ON sr.session_id=bs.session_id
        WHERE NOT EXISTS(SELECT 1 FROM agent_board_project_runtime WHERE project_id=p.id)
    """)
    rows = conn.exec_driver_sql("""
        SELECT p.id,p.workspace_path,p.owner_session_id,r.runtime_type,r.daemon_id
        FROM agent_board_project p JOIN agent_board_project_runtime r ON r.project_id=p.id
        WHERE p.workspace_key IS NULL OR p.workspace_key=''
    """).all()
    for project_id, path, owner, runtime, daemon_id in rows:
        scope = (
            f"daemon:{daemon_id or ''}"
            if runtime in ("daemon", "native")
            else "sandbox"
        )
        key = json.dumps(
            ["session", owner] if owner else [scope, path],
            ensure_ascii=False,
            separators=(",", ":"),
        )
        conn.exec_driver_sql(
            "UPDATE agent_board_project SET workspace_key=? WHERE id=?",
            (key, project_id),
        )
    conn.exec_driver_sql(
        "CREATE UNIQUE INDEX uq_agent_board_project_workspace ON agent_board_project(user_id,workspace_key)"
    )


def _auth(conn: sa.Connection, host_id: str) -> None:
    for table, column, decl in (
        ("users", "avatar_url", "TEXT"),
        ("users", "display_name", "TEXT"),
        ("users", "org_id", "TEXT"),
        ("user_api_keys", "plaintext", "TEXT"),
        ("user_api_keys", "managed", "BOOLEAN NOT NULL DEFAULT 0"),
        ("user_profiles", "response_effort", "INTEGER NOT NULL DEFAULT 5"),
    ):
        if column not in _columns(conn, table):
            conn.exec_driver_sql(f"ALTER TABLE {table} ADD COLUMN {column} {decl}")


def _analytics(conn: sa.Connection, host_id: str) -> None:
    cols = {
        row[1] for row in conn.exec_driver_sql("PRAGMA table_info(app_analytics_apps)")
    }
    if not cols or "short_id" in cols:
        return
    conn.exec_driver_sql("ALTER TABLE app_analytics_apps ADD COLUMN short_id TEXT")
    conn.exec_driver_sql(
        "CREATE UNIQUE INDEX IF NOT EXISTS ix_app_analytics_apps_short_id ON app_analytics_apps (short_id)"
    )


def _daemon(conn: sa.Connection, host_id: str) -> None:
    cols = {
        row[1] for row in conn.exec_driver_sql("PRAGMA table_info(daemon_instances)")
    }
    if not cols:
        return
    for column, decl in (
        ("machine_id", "TEXT"),
        ("hostname", "TEXT"),
        ("os", "TEXT"),
        ("arch", "TEXT"),
        ("blade_home", "TEXT"),
        ("workspace", "TEXT"),
        ("allowed_paths", "TEXT NOT NULL DEFAULT '[\"~/\"]'"),
        ("agent_runtimes", "TEXT NOT NULL DEFAULT '[]'"),
        ("last_seen_at", "TEXT"),
        ("daemon_version", "TEXT"),
    ):
        if column not in cols:
            conn.exec_driver_sql(
                f"ALTER TABLE daemon_instances ADD COLUMN {column} {decl}"
            )
    if "machine_id" not in cols:
        conn.exec_driver_sql(
            "UPDATE daemon_instances SET machine_id = id WHERE machine_id IS NULL"
        )
    if "key" in cols:
        conn.exec_driver_sql(
            "UPDATE daemon_instances SET key = id WHERE key IS NULL OR key = ''"
        )


def _prod(conn: sa.Connection, host_id: str) -> None:
    if sa.inspect(conn).has_table("prod_solution_agent_binding_item"):
        _reject_rows(conn, "prod_solution_agent_binding_item", "1=1")
        conn.exec_driver_sql("DROP TABLE IF EXISTS prod_solution_agent_binding_item")
    if sa.inspect(conn).has_table("prod_solution_agent_binding"):
        _reject_rows(conn, "prod_solution_agent_binding", "1=1")
        conn.exec_driver_sql("DROP TABLE IF EXISTS prod_solution_agent_binding")
    for column, decl in (
        ("session_id", "TEXT"),
        ("ai_assist", "INTEGER NOT NULL DEFAULT 0"),
        ("flow_session_id", "TEXT"),
        ("flow_ai_assist", "INTEGER NOT NULL DEFAULT 0"),
        ("architecture_session_id", "TEXT"),
        ("architecture_ai_assist", "INTEGER NOT NULL DEFAULT 0"),
        ("current_architecture_version", "INTEGER NOT NULL DEFAULT 0"),
    ):
        if column not in _columns(conn, "prod_solution"):
            conn.exec_driver_sql(
                f"ALTER TABLE prod_solution ADD COLUMN {column} {decl}"
            )
    conn.exec_driver_sql(
        "\n                UPDATE prod_solution\n                SET flow_session_id = COALESCE(flow_session_id, session_id),\n                    flow_ai_assist = CASE\n                        WHEN flow_ai_assist = 0 AND ai_assist = 1 THEN 1\n                        ELSE flow_ai_assist\n                    END\n                WHERE (flow_session_id IS NULL AND session_id IS NOT NULL) OR (flow_ai_assist = 0 AND ai_assist = 1)\n                "
    )
    default_architecture_nodes = json.dumps(
        [{"id": "root", "name": "组织", "parent_id": None, "dashed_parent_ids": []}],
        ensure_ascii=False,
    )
    default_viewport = json.dumps({"x": 0, "y": 0, "zoom": 1}, ensure_ascii=False)
    conn.exec_driver_sql(
        "\n                INSERT OR IGNORE INTO prod_solution_architecture (\n                    prod_solution_id, version, nodes_json, edges_json, viewport_json,\n                    change_message, change_type, rollback_from_version, is_published, created_by, created_at\n                )\n                SELECT id, 1, ?, '[]', ?, '初始化架构', 'save', NULL, 0, created_by, created_at\n                FROM prod_solution\n                WHERE current_architecture_version = 0\n                ",
        (default_architecture_nodes, default_viewport),
    )
    conn.exec_driver_sql(
        "UPDATE prod_solution SET current_architecture_version = 1 WHERE current_architecture_version = 0"
    )


def _ports(conn: sa.Connection, host_id: str) -> None:
    for table, old_pk_ddl, data_cols_ddl, data_cols in _LEGACY_REBUILDS:
        cols = {row[1] for row in conn.exec_driver_sql(f"PRAGMA table_info({table})")}
        if "host_id" in cols:
            continue
        old_pk = old_pk_ddl.split()[0]
        data_col_list = ", ".join(data_cols)
        source_data_cols = ", ".join(
            (column if column in cols else "NULL" for column in data_cols)
        )
        conn.exec_driver_sql(
            f"CREATE TABLE {table}_new (host_id TEXT NOT NULL, {old_pk_ddl}, {data_cols_ddl}, PRIMARY KEY (host_id, {old_pk}))"
        )
        conn.exec_driver_sql(
            f"INSERT INTO {table}_new (host_id, {old_pk}, {data_col_list}) SELECT ?, {old_pk}, {source_data_cols} FROM {table}",
            (host_id,),
        )
        conn.exec_driver_sql(f"DROP TABLE {table}")
        conn.exec_driver_sql(f"ALTER TABLE {table}_new RENAME TO {table}")
    port_cols = {
        row[1] for row in conn.exec_driver_sql("PRAGMA table_info(sandbox_port_pool)")
    }
    if "user_id" not in port_cols:
        conn.exec_driver_sql("ALTER TABLE sandbox_port_pool ADD COLUMN user_id TEXT")


def _multica(conn: sa.Connection, host_id: str) -> None:
    for column, decl in (
        ("token_hash", "TEXT NOT NULL DEFAULT ''"),
        ("last_verified_at", "TEXT"),
    ):
        if column not in _columns(conn, "multica_user_token_map"):
            conn.exec_driver_sql(
                f"ALTER TABLE multica_user_token_map ADD COLUMN {column} {decl}"
            )


_SQLITE_FK_ORPHAN_CLEANUPS: tuple[tuple[str, str, str, str, str], ...] = (
    (
        "agent_board_project_runtime",
        "project_id",
        "agent_board_project",
        "id",
        "delete",
    ),
    ("agent_board_session", "project_id", "agent_board_project", "id", "delete"),
    ("agent_board_agent_config", "project_id", "agent_board_project", "id", "delete"),
    ("agent_board_task", "project_id", "agent_board_project", "id", "delete"),
    (
        "agent_board_task",
        "agent_config_id",
        "agent_board_agent_config",
        "id",
        "set_null",
    ),
    ("agent_board_task_event", "project_id", "agent_board_project", "id", "delete"),
    ("agent_board_task_event", "task_id", "agent_board_task", "id", "delete"),
    ("payload_annotations", "payload_id", "llm_payloads", "id", "delete"),
)
BOARD_SESSION_BACKFILL_FROM_TASK = "\nUPDATE agent_board_session\nSET board_task_id = (\n        SELECT t.id FROM agent_board_task t\n        WHERE t.session_id = agent_board_session.session_id\n        ORDER BY t.id DESC LIMIT 1\n    ),\n    board_task_origin_session_id = (\n        SELECT t.origin_session_id FROM agent_board_task t\n        WHERE t.session_id = agent_board_session.session_id\n        ORDER BY t.id DESC LIMIT 1\n    )\nWHERE board_task_id IS NULL\n  AND EXISTS (\n        SELECT 1 FROM agent_board_task t\n        WHERE t.session_id = agent_board_session.session_id\n  )\n"
BOARD_SESSION_BACKFILL_FROM_RUN = "\nUPDATE agent_board_session\nSET board_task_id = (\n        SELECT r.task_id FROM agent_board_task_run r\n        WHERE r.session_id = agent_board_session.session_id\n        ORDER BY r.id DESC LIMIT 1\n    ),\n    board_task_origin_session_id = (\n        SELECT r.origin_session_id FROM agent_board_task_run r\n        WHERE r.session_id = agent_board_session.session_id\n        ORDER BY r.id DESC LIMIT 1\n    )\nWHERE board_task_id IS NULL\n  AND EXISTS (\n        SELECT 1 FROM agent_board_task_run r\n        WHERE r.session_id = agent_board_session.session_id\n  )\n"


def _backfill_board_session_links(conn) -> None:
    conn.exec_driver_sql(BOARD_SESSION_BACKFILL_FROM_TASK)
    has_runs = conn.exec_driver_sql(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='agent_board_task_run'"
    ).first()
    if has_runs:
        conn.exec_driver_sql(BOARD_SESSION_BACKFILL_FROM_RUN)


_PORT_LEASE_TABLE_DDL = "\nCREATE TABLE app_dev_port_lease_new (\n    id              INTEGER PRIMARY KEY AUTOINCREMENT,\n    host_id         TEXT NOT NULL,\n    scope_kind      TEXT NOT NULL,\n    scope_id        TEXT NOT NULL,\n    runtime_user_id TEXT NOT NULL,\n    host_port       INTEGER NOT NULL,\n    preview_path    TEXT,\n    acquired_at     TEXT NOT NULL,\n    last_active_at  TEXT,\n    last_command    TEXT,\n    created_at      TEXT NOT NULL,\n    updated_at      TEXT NOT NULL,\n    CONSTRAINT uq_app_dev_port_lease_port\n        UNIQUE (host_id, runtime_user_id, host_port)\n)\n"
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


def _drop_port_lease_service_name(conn) -> None:
    conn.exec_driver_sql(
        "UPDATE app_dev_port_lease SET last_command = service_name WHERE last_command IS NULL"
    )
    conn.exec_driver_sql(
        "UPDATE app_dev_port_lease SET last_active_at = ? WHERE last_active_at IS NULL",
        (datetime.now(timezone.utc).isoformat(),),
    )
    columns = ", ".join(_PORT_LEASE_COPY_COLUMNS)
    conn.exec_driver_sql(_PORT_LEASE_TABLE_DDL)
    conn.exec_driver_sql(
        f"INSERT INTO app_dev_port_lease_new ({columns}) SELECT {columns} FROM app_dev_port_lease"
    )
    conn.exec_driver_sql("DROP TABLE app_dev_port_lease")
    conn.exec_driver_sql(
        "ALTER TABLE app_dev_port_lease_new RENAME TO app_dev_port_lease"
    )
    conn.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS idx_app_dev_port_lease_scope ON app_dev_port_lease (scope_kind, scope_id, runtime_user_id)"
    )


def _sqlite_schema_objects(conn: sa.Connection) -> dict[str, str]:
    return {
        str(row[0]): str(row[1])
        for row in conn.exec_driver_sql(
            "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view')"
        )
    }


def _ensure_sqlite_chat_groups(
    conn: sa.Connection, columns: set[str]
) -> tuple[set[str], bool]:
    """把旧 SQLite 库的 ``chat_projects``/``chat_project_id`` 改成分组命名。

    分组和分组指令是用户数据，这里只改名或搬行，不重建、不丢弃：

    - 只有旧表时整表改名；``create_all`` 已经先建出新空表时把旧表的行搬过来再删旧表。
    - 旧列只在没有新列时改名（SQLite 3.25+ 支持 ``RENAME COLUMN``）。
    - 旧表名的只读视图不再保留：它保护不到旧镜像（列名已经变了，旧查询照样报错），
      所以这里幂等清掉，不再新建。
    """
    objects = _sqlite_schema_objects(conn)
    if objects.get("chat_projects") == "table":
        if "chat_groups" in objects:
            conn.exec_driver_sql(
                "INSERT OR IGNORE INTO chat_groups (id, user_id, name, instructions, created_at, updated_at) SELECT id, user_id, name, instructions, created_at, updated_at FROM chat_projects"
            )
            conn.exec_driver_sql("DROP TABLE chat_projects")
        else:
            conn.exec_driver_sql("ALTER TABLE chat_projects RENAME TO chat_groups")
    elif objects.get("chat_projects") == "view":
        conn.exec_driver_sql("DROP VIEW IF EXISTS chat_projects")
    conn.exec_driver_sql(
        "CREATE TABLE IF NOT EXISTS chat_groups (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, instructions TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
    )
    conn.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS idx_chat_groups_user_updated ON chat_groups (user_id, updated_at)"
    )
    conn.exec_driver_sql("DROP INDEX IF EXISTS idx_chat_projects_user_updated")
    if "chat_group_id" not in columns and "chat_project_id" in columns:
        conn.exec_driver_sql(
            "ALTER TABLE sessions RENAME COLUMN chat_project_id TO chat_group_id"
        )
        columns = columns - {"chat_project_id"} | {"chat_group_id"}
    return (columns, objects.get("chat_projects") == "table")


def ensure_sqlite_legacy_columns(conn: sa.Connection) -> None:
    """Add columns missing from old SQLite databases without deleting data."""
    columns = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(sessions)")}
    columns, migrated_legacy_groups = _ensure_sqlite_chat_groups(conn, columns)
    needs_workspace_path_backfill = "workspace_path" not in columns
    for name, declaration in (
        ("user_id", "TEXT"),
        ("solution_id", "TEXT"),
        ("solution_identity_json", "TEXT"),
        ("biz_role_id", "TEXT"),
        ("model", "TEXT"),
        ("shared", "INTEGER NOT NULL DEFAULT 0"),
        ("replay_state", "TEXT"),
        ("last_sequence", "INTEGER NOT NULL DEFAULT 0"),
        ("is_pinned", "INTEGER NOT NULL DEFAULT 0"),
        ("pinned_at", "TEXT"),
        ("is_example", "INTEGER NOT NULL DEFAULT 0"),
        ("memory_enabled", "INTEGER NOT NULL DEFAULT 1"),
        ("is_persistent", "INTEGER DEFAULT 0"),
        ("is_headless", "INTEGER NOT NULL DEFAULT 0"),
        ("session_env", "TEXT"),
        ("plugin_selection", "TEXT"),
        ("compaction_ratio", "REAL"),
        ("workspace_id", "TEXT"),
        ("workspace_path", "TEXT"),
        ("disable_tools_json", "TEXT NOT NULL DEFAULT '[]'"),
        ("feedback_eligible_entry_id", "TEXT"),
        ("ba_version", "TEXT"),
        ("sandbox_version", "TEXT"),
        ("chat_group_id", "TEXT"),
        ("initiator", "TEXT"),
    ):
        if name not in columns:
            conn.exec_driver_sql(
                f"ALTER TABLE sessions ADD COLUMN {name} {declaration}"
            )
    if "initiator" not in columns and sa.inspect(conn).has_table("llm_call_metrics"):
        conn.exec_driver_sql(
            "\n            UPDATE sessions SET initiator = COALESCE((\n                SELECT source FROM llm_call_metrics\n                WHERE session_id = sessions.id AND loop_name = 'root'\n                  AND source IN ('ui', 'sdk')\n                ORDER BY finished_at, id LIMIT 1\n            ), 'unknown') WHERE initiator IS NULL\n        "
        )
    elif "initiator" not in columns:
        conn.exec_driver_sql(
            "UPDATE sessions SET initiator = 'unknown' WHERE initiator IS NULL"
        )
    conn.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS idx_sessions_chat_group ON sessions (chat_group_id)"
    )
    conn.exec_driver_sql("DROP INDEX IF EXISTS idx_sessions_chat_project")
    group_columns = {
        row[1] for row in conn.exec_driver_sql("PRAGMA table_info(chat_groups)")
    }
    if "initiator" not in group_columns:
        conn.exec_driver_sql("ALTER TABLE chat_groups ADD COLUMN initiator TEXT")
    if "initiator" not in group_columns or migrated_legacy_groups:
        conn.exec_driver_sql(
            "\n        UPDATE chat_groups SET initiator = 'sdk'\n        WHERE initiator IS NULL\n          AND EXISTS (\n              SELECT 1 FROM sessions WHERE chat_group_id = chat_groups.id\n          )\n          AND NOT EXISTS (\n              SELECT 1 FROM sessions WHERE chat_group_id = chat_groups.id\n                AND (initiator IS NULL OR initiator <> 'sdk')\n          )\n        "
        )
    if needs_workspace_path_backfill:
        conn.exec_driver_sql(
            "UPDATE sessions SET workspace_path = ? || id WHERE user_id IS NOT NULL AND TRIM(user_id) != ''",
            (f"{WORKSPACE_PARENT_PATH}/",),
        )


_LEGACY_REBUILDS = (
    (
        "sandbox_port_pool",
        "host_port INTEGER NOT NULL",
        "user_id TEXT, allocated_at REAL, released_at REAL",
        ("user_id", "allocated_at", "released_at"),
    ),
)


def _payload(conn: sa.Connection, host_id: str) -> None:
    _rebuild_payload(conn)
    cols = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(llm_payloads)")}
    for col, col_def in (
        ("source", "TEXT DEFAULT 'ui'"),
        ("prompt_tokens", "INTEGER"),
        ("completion_tokens", "INTEGER"),
        ("cached_tokens", "INTEGER"),
        ("loop_name", "TEXT NOT NULL DEFAULT 'root'"),
        ("request_url", "TEXT"),
        ("decision_trace_json", "TEXT"),
        ("message_count", "INTEGER"),
        ("tools_count", "INTEGER"),
    ):
        if col not in cols:
            conn.exec_driver_sql(f"ALTER TABLE llm_payloads ADD COLUMN {col} {col_def}")
    metric_cols = {
        row[1] for row in conn.exec_driver_sql("PRAGMA table_info(llm_call_metrics)")
    }
    if "node_id" not in metric_cols:
        conn.exec_driver_sql("ALTER TABLE llm_call_metrics ADD COLUMN node_id TEXT")
    if "stream_duration_ms" not in metric_cols:
        conn.exec_driver_sql(
            "ALTER TABLE llm_call_metrics ADD COLUMN stream_duration_ms INTEGER"
        )
    cutoff = (
        datetime.now(timezone.utc) - timedelta(days=METRICS_RETENTION_DAYS)
    ).isoformat()
    result = conn.exec_driver_sql(
        "\n                INSERT OR IGNORE INTO llm_call_metrics\n                (id, session_id, loop_name, chat_run_id, model, source,\n                 finished_at, duration_ms, error, prompt_tokens,\n                 completion_tokens, cached_tokens)\n                SELECT id, session_id, loop_name, chat_run_id, model,\n                       COALESCE(source, 'ui'), finished_at, duration_ms, error,\n                       prompt_tokens, completion_tokens, cached_tokens\n                FROM llm_payloads\n                WHERE finished_at IS NOT NULL AND finished_at >= ?\n                ",
        (cutoff,),
    )
    if result.rowcount:
        logger.info("backfilled %d legacy LLM call metrics", result.rowcount)
    duplicates = """
        SELECT old.id FROM llm_payloads old WHERE EXISTS (
            SELECT 1 FROM llm_payloads newer
            WHERE newer.session_id=old.session_id AND newer.loop_name=old.loop_name
              AND (newer.seq>old.seq OR (newer.seq=old.seq AND newer.id>old.id))
        )
    """
    conn.exec_driver_sql(
        f"DELETE FROM payload_annotations WHERE payload_id IN ({duplicates})"
    )
    conn.exec_driver_sql(f"DELETE FROM llm_payloads WHERE id IN ({duplicates})")
    conn.exec_driver_sql(
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_payloads_session_loop ON llm_payloads(session_id, loop_name)"
    )
    _annotation_nullable(conn)


def _annotation_nullable(conn: sa.Connection) -> None:
    columns = conn.exec_driver_sql("PRAGMA table_info(payload_annotations)").fetchall()
    needs_migration = any(
        (row[1] in {"anchor_offset", "anchor_length"} and row[3] for row in columns)
    )
    if not needs_migration:
        return
    conn.exec_driver_sql(
        "ALTER TABLE payload_annotations RENAME TO payload_annotations_old"
    )
    conn.exec_driver_sql(
        "\n            CREATE TABLE payload_annotations (\n                id TEXT PRIMARY KEY,\n                payload_id TEXT NOT NULL REFERENCES llm_payloads(id) ON DELETE CASCADE,\n                session_id TEXT NOT NULL,\n                message_index INTEGER,\n                anchor_text TEXT NOT NULL,\n                anchor_offset INTEGER,\n                anchor_length INTEGER,\n                comment TEXT NOT NULL,\n                created_at TEXT NOT NULL,\n                updated_at TEXT NOT NULL\n            )\n            "
    )
    conn.exec_driver_sql(
        "\n            INSERT INTO payload_annotations\n            (id, payload_id, session_id, message_index, anchor_text,\n             anchor_offset, anchor_length, comment, created_at, updated_at)\n            SELECT id, payload_id, session_id, message_index, anchor_text,\n                   anchor_offset, anchor_length, comment, created_at, updated_at\n            FROM payload_annotations_old\n            "
    )
    conn.exec_driver_sql("DROP TABLE payload_annotations_old")


def _rebuild_payload(conn) -> None:
    rows = conn.exec_driver_sql("PRAGMA table_info(llm_payloads)").fetchall()
    body_column = next((row for row in rows if row[1] == "request_body_json"), None)
    if body_column is None or not body_column[3]:
        return
    old_columns = {str(row[1]) for row in rows}
    copy_columns = [c for c in _LLM_PAYLOAD_COLUMNS if c in old_columns]
    column_list = ", ".join(copy_columns)
    conn.exec_driver_sql(_llm_payloads_rebuild_ddl())
    conn.exec_driver_sql(
        f"INSERT INTO llm_payloads_new ({column_list}) SELECT {column_list} FROM llm_payloads"
    )
    conn.exec_driver_sql("DROP TABLE llm_payloads")
    conn.exec_driver_sql("ALTER TABLE llm_payloads_new RENAME TO llm_payloads")
    conn.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS idx_payloads_session ON llm_payloads (session_id, seq)"
    )


_LLM_PAYLOAD_COLUMNS = tuple(
    (column.name for column in db_models.LlmPayload.__table__.columns)
)
METRICS_RETENTION_DAYS = 30


def _llm_payloads_rebuild_ddl():
    from sqlalchemy.schema import CreateTable

    table = cast(sa.Table, db_models.LlmPayload.__table__).to_metadata(
        sa.MetaData(), name="llm_payloads_new"
    )
    return str(CreateTable(table).compile(dialect=dialect()))


def _retired_runtime_tables(conn: sa.Connection) -> None:
    # The pre-Alembic snapshot and historical migrations still reference these
    # tables. They are removed at head and are never part of the live metadata.
    metadata = sa.MetaData()
    db_models.Base.metadata.tables["agent_board_project"].to_metadata(metadata)
    sa.Table("session_runtime", metadata,
        sa.Column("session_id", sa.Text, primary_key=True),
        sa.Column("runtime_type", sa.Text, nullable=False),
        sa.Column("daemon_id", sa.Text), sa.Column("agent_runtime_id", sa.Text),
        sa.Column("provider_thread_id", sa.Text), sa.Column("blade_home", sa.Text),
        sa.Column("bound_at", sa.Text, nullable=False),
        sa.Column("runtime_generation", sa.Integer, nullable=False, server_default="1"),
        sa.Column("runtime_state", sa.Text, nullable=False, server_default="active"),
    ).create(conn, checkfirst=True)
    sa.Table("agent_board_project_runtime", metadata,
        sa.Column("project_id", sa.Integer, sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("runtime_type", sa.Text, nullable=False),
        sa.Column("daemon_id", sa.Text), sa.Column("bound_at", sa.Text, nullable=False),
    ).create(conn, checkfirst=True)


def legacy_sqlite_bootstrap(conn: sa.Connection, host_id: str) -> None:
    db_models.Base.metadata.create_all(conn, checkfirst=True)
    _retired_runtime_tables(conn)
    ensure_sqlite_legacy_columns(conn)
    for repair in (
        _base_schema,
        _memory,
        _biz_role,
        _board,
        _auth,
        _analytics,
        _daemon,
        _prod,
        _ports,
        _multica,
        _payload,
    ):
        repair(conn, host_id)
    _cleanup_orphans(conn, host_id)
    _backfill_extra_task_index(conn)


def _columns(conn, table):
    return {row[1] for row in conn.exec_driver_sql(f"PRAGMA table_info({table})")}


def _reject_rows(conn, table, condition):
    count = conn.exec_driver_sql(
        f"SELECT COUNT(*) FROM {table} WHERE {condition}"
    ).scalar()
    if count:
        raise RuntimeError(
            f"SQLite legacy migration preserves data: {table} has {count} conflicting rows; migration rolled back"
        )


def _backfill_extra_task_index(conn: sa.Connection) -> None:
    indexed_count = conn.exec_driver_sql(
        "SELECT COUNT(*) FROM session_extra_task_index"
    ).fetchone()
    if indexed_count is not None and int(indexed_count[0]) > 0:
        return
    rows = conn.exec_driver_sql(
        "SELECT session_id, extra_json, created_at, updated_at FROM session_extra_info"
    ).fetchall()
    index_rows: list[tuple[str, str, str, str]] = []
    for session_id, extra_json, created_at, updated_at in rows:
        extra = json.loads(str(extra_json))
        if not isinstance(extra, dict):
            continue
        for task_id in sorted(_extract_task_ids(extra)):
            index_rows.append(
                (task_id, str(session_id), str(created_at), str(updated_at))
            )
    if index_rows:
        conn.exec_driver_sql(
            "INSERT OR IGNORE INTO session_extra_task_index "
            "(task_id, session_id, created_at, updated_at) VALUES (?, ?, ?, ?)",
            index_rows,
        )
