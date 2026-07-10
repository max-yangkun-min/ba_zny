"""SQLite 存量库的一次性补列/整表重建迁移——仅 SQLite 分支调用。

从 store.py 拆出：PG 空库由 Alembic 建表，不经过这里；只有老盒子上的
SQLite 库首次升级时才需要跑这些 DDL（幂等，列/表已就位时全部跳过）。
"""

from __future__ import annotations

from sqlalchemy.engine import Engine

from .models import ModuleBlueprint


def ensure_sqlite_legacy_columns(
    engine: Engine, module_blueprints: tuple[ModuleBlueprint, ...]
) -> None:
    with engine.begin() as conn:
        software_cols = {
            row[1] for row in conn.exec_driver_sql("PRAGMA table_info(software_factory_software)")
        }
        if "issue_session_id" not in software_cols:
            conn.exec_driver_sql(
                "ALTER TABLE software_factory_software ADD COLUMN issue_session_id TEXT"
            )
        conn.exec_driver_sql("DROP TABLE IF EXISTS software_factory_module")

        topic_cols = {
            row[1] for row in conn.exec_driver_sql("PRAGMA table_info(software_factory_topic)")
        }
        if "description" not in topic_cols:
            conn.exec_driver_sql(
                "ALTER TABLE software_factory_topic ADD COLUMN description TEXT NOT NULL DEFAULT ''"
            )

        module_cols = {
            row[1]
            for row in conn.exec_driver_sql("PRAGMA table_info(software_factory_topic_module)")
        }
        if "assignee_name" not in module_cols:
            conn.exec_driver_sql(
                "ALTER TABLE software_factory_topic_module ADD COLUMN assignee_name TEXT"
            )
        if "assignee_type" not in module_cols:
            conn.exec_driver_sql(
                "ALTER TABLE software_factory_topic_module ADD COLUMN assignee_type TEXT"
            )
        if "sub_key" not in module_cols:
            # 老库整表重建：加 sub_key/label/opt 列（一次性迁移，PG 空库无此问题）。
            conn.exec_driver_sql(
                """
                CREATE TABLE software_factory_topic_module_new (
                    software_id   INTEGER NOT NULL,
                    topic_key     TEXT NOT NULL,
                    module_key    TEXT NOT NULL,
                    module_name   TEXT NOT NULL,
                    required      INTEGER NOT NULL DEFAULT 0,
                    enabled       INTEGER NOT NULL DEFAULT 1,
                    order_index   INTEGER NOT NULL DEFAULT 0,
                    session_id    TEXT,
                    sub_key       TEXT NOT NULL DEFAULT 'default',
                    label         TEXT NOT NULL DEFAULT '',
                    opt           TEXT NOT NULL DEFAULT '{}',
                    assignee_name TEXT,
                    assignee_type TEXT,
                    timeline_json TEXT NOT NULL DEFAULT '[]',
                    created_at    TEXT NOT NULL,
                    updated_at    TEXT NOT NULL,
                    PRIMARY KEY (software_id, topic_key, module_key, sub_key),
                    FOREIGN KEY (software_id, topic_key)
                        REFERENCES software_factory_topic(software_id, topic_key)
                        ON DELETE CASCADE
                )
                """
            )
            conn.exec_driver_sql(
                """
                INSERT INTO software_factory_topic_module_new
                    (software_id, topic_key, module_key, module_name, required, enabled,
                     order_index, session_id, sub_key, label, opt, assignee_name, assignee_type,
                     timeline_json, created_at, updated_at)
                SELECT software_id, topic_key, module_key, module_name, required, enabled,
                       order_index, session_id, 'default', '', '{}', assignee_name, assignee_type,
                       timeline_json, created_at, updated_at
                FROM software_factory_topic_module
                """
            )
            conn.exec_driver_sql("DROP TABLE software_factory_topic_module")
            conn.exec_driver_sql(
                "ALTER TABLE software_factory_topic_module_new "
                "RENAME TO software_factory_topic_module"
            )
            conn.exec_driver_sql(
                "CREATE INDEX IF NOT EXISTS idx_software_factory_topic_module_order "
                "ON software_factory_topic_module(software_id, topic_key, order_index ASC)"
            )
        for blueprint in module_blueprints:
            conn.exec_driver_sql(
                "UPDATE software_factory_topic_module SET module_name = ? "
                "WHERE module_key = ? AND module_name != ?",
                (blueprint.name, blueprint.key, blueprint.name),
            )
