from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest
import yaml

from blade_agent.host.sessions.index import SessionIndex
from blade_agent.host.sessions.manager import SessionManager
from blade_agent.host.solutions import (
    CorruptedSessionError,
    HubSolutionRef,
    SolutionSourceFilter,
)


def _create_legacy_sessions_table(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path)
    conn.execute(
        """
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            intent TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'created',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            user_id TEXT
        )
        """
    )
    return conn


def test_add_solution_id_migration_is_idempotent(tmp_path: Path) -> None:
    # 补列逻辑现在挂在构造期（_ensure_sqlite_legacy_columns），"幂等"改成
    # 验证反复打开同一个库不报错、solution_id 列始终都在。
    SessionIndex(tmp_path)
    SessionIndex(tmp_path)

    raw = sqlite3.connect(tmp_path / ".sessions.db")
    columns = {row[1] for row in raw.execute("PRAGMA table_info(sessions)").fetchall()}
    raw.close()

    assert "solution_id" in columns


def test_create_table_contains_solution_id(tmp_path: Path) -> None:
    SessionIndex(tmp_path)

    raw = sqlite3.connect(tmp_path / ".sessions.db")
    columns = {row[1] for row in raw.execute("PRAGMA table_info(sessions)").fetchall()}
    raw.close()

    assert {"solution_id", "solution_identity_json", "template_id"} <= columns


def test_create_writes_solution_id_and_rejects_mutual_ids(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)

    info = index.create("sess-1", "intent", solution_id="default")

    assert info.solution_id == "general_chat"
    assert info.solution_ref is not None
    assert info.biz_role_id == "default"
    assert info.template_id is None
    with pytest.raises(ValueError, match="mutually exclusive"):
        index.create(
            "sess-2",
            "intent",
            solution_id="default",
            template_id="ship_attack",
        )


def test_row_with_both_ids_is_corrupted(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    now = "2026-05-06T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id, template_id) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("bad", "intent", "created", now, now, "default", "ship_attack"),
    )
    raw.commit()
    raw.close()

    with pytest.raises(CorruptedSessionError):
        index.get("bad")


@pytest.mark.parametrize(
    ("solution_id", "template_id"),
    [(None, None), ("default", None), (None, "default"), (None, "vibe_coding")],
)
def test_startup_migrates_plain_chat_rows_to_general_chat(
    tmp_path: Path,
    solution_id: str | None,
    template_id: str | None,
) -> None:
    SessionIndex(tmp_path)
    now = "2026-07-15T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id, template_id) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("legacy", "intent", "created", now, now, solution_id, template_id),
    )
    # 模拟升级前数据库：表结构已经存在，但一次性迁移尚未执行。
    raw.execute("DELETE FROM session_index_migrations")
    raw.commit()
    raw.close()

    index = SessionIndex(tmp_path)
    info = index.get("legacy")
    assert info is not None
    assert info.solution_id == "general_chat"
    assert info.biz_role_id == "default"
    assert info.template_id is None

    raw = sqlite3.connect(tmp_path / ".sessions.db")
    row = raw.execute(
        "SELECT solution_id, biz_role_id, template_id FROM sessions WHERE id='legacy'"
    ).fetchone()
    raw.close()
    assert row == ("general_chat", "default", None)

    SessionIndex(tmp_path)


def test_existing_table_is_altered_with_solution_id(tmp_path: Path) -> None:
    conn = sqlite3.connect(tmp_path / ".sessions.db")
    conn.execute(
        """
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            intent TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'created',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """
    )
    conn.commit()
    conn.close()

    SessionIndex(tmp_path)
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    columns = {row[1] for row in raw.execute("PRAGMA table_info(sessions)").fetchall()}
    raw.close()

    assert "solution_id" in columns


def test_v1035_upgrade_backfills_user_session_workspace_paths(tmp_path: Path) -> None:
    conn = _create_legacy_sessions_table(tmp_path / ".sessions.db")
    now = "2026-07-23T00:00:00+00:00"
    conn.executemany(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, user_id) "
        "VALUES (?, 'intent', 'created', ?, ?, ?)",
        (
            ("standalone", now, now, "user-1"),
            ("project-session", now, now, "user-2"),
            ("anonymous", now, now, None),
            ("blank-user", now, now, "  "),
        ),
    )
    conn.commit()
    conn.close()

    SessionIndex(tmp_path)
    SessionIndex(tmp_path)

    raw = sqlite3.connect(tmp_path / ".sessions.db")
    rows = dict(raw.execute("SELECT id, workspace_path FROM sessions").fetchall())
    raw.close()
    assert rows == {
        "standalone": "/root/智能助手工作空间/standalone",
        "project-session": "/root/智能助手工作空间/project-session",
        "anonymous": None,
        "blank-user": None,
    }


def test_existing_workspace_path_column_is_not_backfilled(tmp_path: Path) -> None:
    conn = _create_legacy_sessions_table(tmp_path / ".sessions.db")
    conn.execute("ALTER TABLE sessions ADD COLUMN workspace_path TEXT")
    now = "2026-07-23T00:00:00+00:00"
    conn.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, user_id, workspace_path) "
        "VALUES ('project-session', 'intent', 'created', ?, ?, 'user-1', NULL)",
        (now, now),
    )
    conn.commit()
    conn.close()

    SessionIndex(tmp_path)
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    workspace_path = raw.execute(
        "SELECT workspace_path FROM sessions WHERE id = 'project-session'"
    ).fetchone()
    raw.close()

    assert workspace_path == (None,)


def test_startup_preserves_and_normalizes_retired_solutions(tmp_path: Path) -> None:
    SessionIndex(tmp_path)
    now = "2026-07-15T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.executemany(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id, biz_role_id) "
        "VALUES (?, 'intent', 'created', ?, ?, ?, ?)",
        [
            ("old-vibe", now, now, "vibe-coding-v2", "frontend"),
            ("old-factory", now, now, "software_factory", None),
            ("active", now, now, "app-dev", None),
        ],
    )
    raw.execute("DELETE FROM session_index_migrations")
    raw.commit()
    raw.close()

    reopened = SessionIndex(tmp_path)

    old_vibe = reopened.get("old-vibe")
    old_factory = reopened.get("old-factory")
    active = reopened.get("active")
    assert old_vibe is not None
    assert old_vibe.solution_id == "general_chat"
    assert old_vibe.biz_role_id == "default"
    assert old_factory is not None
    assert old_factory.solution_id == "general_chat"
    assert active is not None
    assert active.solution_id == "app-dev"


def test_startup_preserves_real_solution_with_default_compatibility_template(
    tmp_path: Path,
) -> None:
    SessionIndex(tmp_path)
    now = "2026-07-15T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id, biz_role_id, template_id) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (
            "legacy-solution",
            "intent",
            "created",
            now,
            now,
            "app-dev",
            "default",
            "default",
        ),
    )
    raw.execute("DELETE FROM session_index_migrations")
    raw.commit()
    raw.close()

    info = SessionIndex(tmp_path).get("legacy-solution")

    assert info is not None
    assert info.solution_id == "app-dev"
    assert info.biz_role_id == "default"
    assert info.template_id is None


def test_migrates_hub_coordinate_and_upgrades_snapshot_manifest(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    now = "2026-08-01T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id) "
        "VALUES ('legacy-hub', 'intent', 'created', ?, ?, 'expense-review')",
        (now, now),
    )
    raw.commit()
    raw.close()
    blade_dir = tmp_path / "legacy-hub" / ".blade"
    snapshot = blade_dir / "session-solution"
    snapshot.mkdir(parents=True)
    (snapshot / "solution.yaml").write_text(
        "id: expense-review\nname: Expense Review\nmanifest_version: 3\n",
        encoding="utf-8",
    )
    (blade_dir / "session-setup.json").write_text(
        json.dumps(
            {
                "solution_id": "expense-review",
                "solution_registry_id": "acme/expense-review",
            }
        ),
        encoding="utf-8",
    )

    manager = SessionManager(tmp_path, index=index)
    manager.migrate_solution_identities(frozenset({"general_chat"}))

    info = index.get("legacy-hub")
    assert info is not None
    assert info.solution_ref == HubSolutionRef(org="acme", name="expense-review")
    assert info.solution_id == "acme/expense-review"
    migrated_manifest = yaml.safe_load(
        (snapshot / "solution.yaml").read_text(encoding="utf-8")
    )
    assert migrated_manifest["id"] == "acme/expense-review"
    setup = json.loads((blade_dir / "session-setup.json").read_text(encoding="utf-8"))
    assert setup["solution_identity"] == {
        "solution_id": "acme/expense-review",
        "source_ref": {
            "source": "hub",
            "org": "acme",
            "name": "expense-review",
        },
    }
    assert "solution_id" not in setup
    assert "solution_registry_id" not in setup
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    stored_legacy_id = raw.execute(
        "SELECT solution_id FROM sessions WHERE id = 'legacy-hub'"
    ).fetchone()[0]
    raw.close()
    assert stored_legacy_id is None


def test_migration_does_not_reuse_unscoped_legacy_global_cache(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    now = "2026-08-01T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id) "
        "VALUES ('legacy-hub-cache', 'intent', 'created', ?, ?, 'expense-review')",
        (now, now),
    )
    raw.commit()
    raw.close()
    blade_dir = tmp_path / "legacy-hub-cache" / ".blade"
    blade_dir.mkdir(parents=True)
    (blade_dir / "session-setup.json").write_text(
        json.dumps({"solution_registry_id": "acme/expense-review"}),
        encoding="utf-8",
    )
    legacy_root = tmp_path / "legacy-solution-cache"
    cached = legacy_root / "expense-review"
    cached.mkdir(parents=True)
    (cached / "solution.yaml").write_text(
        "id: expense-review\nname: Expense Review\nmanifest_version: 3\n",
        encoding="utf-8",
    )
    (cached / "version.txt").write_text("last-used-version", encoding="utf-8")

    manager = SessionManager(tmp_path, index=index)
    manager.migrate_solution_identities(frozenset({"general_chat"}))

    info = index.get("legacy-hub-cache")
    assert info is not None
    assert info.solution_ref == HubSolutionRef(org="acme", name="expense-review")
    snapshot = blade_dir / "session-solution"
    assert not snapshot.exists()
    assert (cached / "version.txt").read_text(encoding="utf-8") == "last-used-version"


def test_migrates_unqualified_legacy_solution_to_snapshot_only(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    now = "2026-08-01T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id) "
        "VALUES ('legacy-local', 'intent', 'created', ?, ?, 'private-draft')",
        (now, now),
    )
    raw.commit()
    raw.close()
    old_source = tmp_path / "legacy-local" / "workspace" / "solution_name"
    old_source.mkdir(parents=True)
    (old_source / "solution.yaml").write_text(
        "id: private-draft\nname: Private Draft\nmanifest_version: 3\n",
        encoding="utf-8",
    )

    manager = SessionManager(tmp_path, index=index)
    manager.migrate_solution_identities(frozenset({"general_chat"}))

    info = index.get("legacy-local")
    assert info is not None
    assert info.solution_ref is None
    assert info.solution_id == "private-draft"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    stored_legacy_id = raw.execute(
        "SELECT solution_id FROM sessions WHERE id = 'legacy-local'"
    ).fetchone()[0]
    raw.close()
    assert stored_legacy_id is None
    assert (
        tmp_path / "legacy-local" / ".blade" / "session-solution" / "solution.yaml"
    ).is_file()


def test_snapshot_manifest_coordinate_does_not_invent_hub_source(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    now = "2026-08-01T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id) "
        "VALUES ('temporary-upload', 'intent', 'created', ?, ?, 'acme/private')",
        (now, now),
    )
    raw.commit()
    raw.close()
    snapshot = tmp_path / "temporary-upload" / ".blade" / "session-solution"
    snapshot.mkdir(parents=True)
    (snapshot / "solution.yaml").write_text(
        "id: acme/private\nname: Private Upload\nmanifest_version: 3\n",
        encoding="utf-8",
    )

    manager = SessionManager(tmp_path, index=index)
    manager.migrate_solution_identities(frozenset({"general_chat"}))

    info = index.get("temporary-upload")
    assert info is not None
    assert info.solution_id == "acme/private"
    assert info.solution_ref is None


def test_migration_preserves_unresolved_legacy_solution_id(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    now = "2026-08-01T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id) "
        "VALUES ('missing-snapshot', 'intent', 'created', ?, ?, 'private-draft')",
        (now, now),
    )
    raw.commit()
    raw.close()

    manager = SessionManager(tmp_path, index=index)
    manager.migrate_solution_identities(frozenset({"general_chat"}))

    info = index.get("missing-snapshot")
    assert info is not None
    assert info.solution_id == "private-draft"
    assert info.solution_ref is None
    assert info.solution_identity is not None


def test_session_index_persists_and_filters_structured_hub_refs(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    org_a = HubSolutionRef(org="org-a", name="shared-name")
    org_b = HubSolutionRef(org="org-b", name="shared-name")

    index.create("org-a-session", "a", solution_ref=org_a)
    index.create("org-b-session", "b", solution_ref=org_b)

    assert [
        item.id
        for item in index.list(
            solution_filter=SolutionSourceFilter(org_a)
        )
    ] == ["org-a-session"]
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    rows = raw.execute(
        "SELECT solution_id, solution_identity_json FROM sessions ORDER BY id"
    ).fetchall()
    raw.close()
    assert rows == [
        (
            None,
            '{"solution_id":"org-a/shared-name","source_ref":'
            '{"name":"shared-name","org":"org-a","source":"hub"}}',
        ),
        (
            None,
            '{"solution_id":"org-b/shared-name","source_ref":'
            '{"name":"shared-name","org":"org-b","source":"hub"}}',
        ),
    ]
