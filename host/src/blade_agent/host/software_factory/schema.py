from __future__ import annotations

import sqlite3

from .models import ModuleBlueprint


def ensure_store_schema(conn: sqlite3.Connection, module_blueprints: list[ModuleBlueprint]) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS software_factory_software (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id       TEXT NOT NULL,
            name          TEXT NOT NULL,
            description   TEXT NOT NULL DEFAULT '',
            issue_session_id TEXT,
            created_at    TEXT NOT NULL,
            updated_at    TEXT NOT NULL
        )
        """
    )
    software_columns = {
        row[1]
        for row in conn.execute("PRAGMA table_info(software_factory_software)").fetchall()
    }
    if "issue_session_id" not in software_columns:
        conn.execute("ALTER TABLE software_factory_software ADD COLUMN issue_session_id TEXT")
    conn.execute("DROP TABLE IF EXISTS software_factory_module")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_software_factory_software_user_created "
        "ON software_factory_software(user_id, created_at DESC)"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS software_factory_shared_file (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            software_id INTEGER NOT NULL,
            module_key  TEXT NOT NULL,
            module_name TEXT NOT NULL,
            session_id  TEXT NOT NULL,
            file_path   TEXT NOT NULL,
            file_name   TEXT NOT NULL,
            created_at  TEXT NOT NULL,
            updated_at  TEXT NOT NULL,
            FOREIGN KEY (software_id) REFERENCES software_factory_software(id) ON DELETE CASCADE
        )
        """
    )
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_software_factory_shared_unique "
        "ON software_factory_shared_file(software_id, module_key, file_path)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_software_factory_shared_updated "
        "ON software_factory_shared_file(software_id, updated_at DESC)"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS software_factory_topic (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            software_id INTEGER NOT NULL,
            topic_key   TEXT NOT NULL,
            title       TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            order_index INTEGER NOT NULL DEFAULT 0,
            created_at  TEXT NOT NULL,
            updated_at  TEXT NOT NULL,
            FOREIGN KEY (software_id) REFERENCES software_factory_software(id) ON DELETE CASCADE
        )
        """
    )
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_software_factory_topic_unique "
        "ON software_factory_topic(software_id, topic_key)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_software_factory_topic_order "
        "ON software_factory_topic(software_id, order_index ASC, id ASC)"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS software_factory_topic_module (
            software_id   INTEGER NOT NULL,
            topic_key     TEXT NOT NULL,
            module_key    TEXT NOT NULL,
            module_name   TEXT NOT NULL,
            required      INTEGER NOT NULL DEFAULT 0,
            enabled       INTEGER NOT NULL DEFAULT 1,
            order_index   INTEGER NOT NULL DEFAULT 0,
            session_id    TEXT,
            assignee_name TEXT,
            assignee_type TEXT,
            timeline_json TEXT NOT NULL DEFAULT '[]',
            created_at    TEXT NOT NULL,
            updated_at    TEXT NOT NULL,
            PRIMARY KEY (software_id, topic_key, module_key),
            FOREIGN KEY (software_id, topic_key)
                REFERENCES software_factory_topic(software_id, topic_key)
                ON DELETE CASCADE
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_software_factory_topic_module_order "
        "ON software_factory_topic_module(software_id, topic_key, order_index ASC)"
    )
    topic_module_columns = {
        row[1]
        for row in conn.execute("PRAGMA table_info(software_factory_topic_module)").fetchall()
    }
    if "assignee_name" not in topic_module_columns:
        conn.execute("ALTER TABLE software_factory_topic_module ADD COLUMN assignee_name TEXT")
    if "assignee_type" not in topic_module_columns:
        conn.execute("ALTER TABLE software_factory_topic_module ADD COLUMN assignee_type TEXT")
    if "sub_key" not in topic_module_columns:
        conn.execute(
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
        conn.execute(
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
        conn.execute("DROP TABLE software_factory_topic_module")
        conn.execute("ALTER TABLE software_factory_topic_module_new RENAME TO software_factory_topic_module")
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_software_factory_topic_module_order "
            "ON software_factory_topic_module(software_id, topic_key, order_index ASC)"
        )
    topic_columns = {
        row[1]
        for row in conn.execute("PRAGMA table_info(software_factory_topic)").fetchall()
    }
    if "description" not in topic_columns:
        conn.execute("ALTER TABLE software_factory_topic ADD COLUMN description TEXT NOT NULL DEFAULT ''")
    for blueprint in module_blueprints:
        conn.execute(
            "UPDATE software_factory_topic_module SET module_name = ? WHERE module_key = ? AND module_name != ?",
            (blueprint.name, blueprint.key, blueprint.name),
        )
    conn.commit()
