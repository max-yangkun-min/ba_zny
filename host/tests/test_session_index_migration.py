from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest
import yaml

from blade_agent.host.sessions.index import SessionIndex
from blade_agent.host.sessions.manager import SessionManager
from blade_agent.host.solutions import (
    BuiltinSolutionRef,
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
            template_id="skill_editor",
        )


def test_row_with_both_ids_is_corrupted(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    now = "2026-05-06T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id, template_id) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("bad", "intent", "created", now, now, "default", "retired_template"),
    )
    raw.commit()
    raw.close()

    with pytest.raises(CorruptedSessionError):
        index.get("bad")


@pytest.mark.parametrize(
    ("solution_id", "template_id"),
    [(None, None), ("default", None), (None, "default"), (None, "retired_template")],
)
def test_startup_migrates_plain_chat_rows_to_general_chat(
    tmp_path: Path,
    solution_id: str | None,
    template_id: str | None,
) -> None:
    original = SessionIndex(tmp_path)
    original.create(
        "active-hub", "intent",
        solution_ref=HubSolutionRef(org="acme", name="review"),
        biz_role_id="reviewer",
    )
    now = "2026-07-15T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id, template_id) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("legacy", "intent", "created", now, now, solution_id, template_id),
    )
    # 模拟升级前数据库：旧版归一化已执行，升级必须处理新增退役身份。
    raw.execute(
        "UPDATE session_index_migrations SET version = 1 "
        "WHERE name = 'normalize_legacy_session_top_level'"
    )
    raw.commit()
    raw.close()

    index = SessionIndex(tmp_path)
    info = index.get("legacy")
    assert info is not None
    assert info.solution_id == "general_chat"
    assert info.solution_ref == BuiltinSolutionRef(name="general_chat")
    assert info.biz_role_id == "default"
    assert info.template_id is None

    raw = sqlite3.connect(tmp_path / ".sessions.db")
    row = raw.execute(
        "SELECT solution_id, biz_role_id, template_id, solution_identity_json "
        "FROM sessions WHERE id='legacy'"
    ).fetchone()
    raw.close()
    assert row[:3] == (None, "default", None)
    assert json.loads(row[3]) == {
        "solution_id": "general_chat",
        "source_ref": {"source": "builtin", "name": "general_chat"},
    }
    active = index.get("active-hub")
    assert active is not None
    assert active.solution_ref == HubSolutionRef(org="acme", name="review")
    assert active.biz_role_id == "reviewer"
    with sqlite3.connect(tmp_path / ".sessions.db") as raw:
        assert raw.execute(
            "SELECT solution_id FROM sessions WHERE id = 'active-hub'"
        ).fetchone() == (None,)

    SessionIndex(tmp_path)


def test_legacy_chat_projects_are_renamed_to_chat_groups(tmp_path: Path) -> None:
    """升级前的 chat_projects/chat_project_id 原地改名成分组命名，数据不丢。"""
    now = "2026-09-11T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "CREATE TABLE sessions ("
        "id TEXT PRIMARY KEY, intent TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'created', "
        "created_at TEXT NOT NULL, updated_at TEXT NOT NULL, plan_summary TEXT, "
        "user_id TEXT, chat_project_id TEXT)"
    )
    raw.execute(
        "CREATE TABLE chat_projects ("
        "id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, "
        "instructions TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
    )
    raw.execute(
        "INSERT INTO chat_projects VALUES ('grp-1', 'user-1', '营销', '只看中文', ?, ?)",
        (now, now),
    )
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, user_id, chat_project_id) "
        "VALUES ('s1', 'intent', 'created', ?, ?, 'user-1', 'grp-1')",
        (now, now),
    )
    raw.commit()
    raw.close()

    index = SessionIndex(tmp_path)
    # 老库可能先被 create_all 建出空 chat_groups，所以两个顺序都要保住数据。
    SessionIndex(tmp_path)

    info = index.get("s1")
    assert info is not None
    assert info.chat_group_id == "grp-1"
    assert [item.id for item in index.list(user_id="user-1", chat_group_id="grp-1")] == [
        "s1"
    ]

    raw = sqlite3.connect(tmp_path / ".sessions.db")
    objects = dict(
        raw.execute(
            "SELECT name, type FROM sqlite_master "
            "WHERE name IN ('chat_groups', 'chat_projects')"
        ).fetchall()
    )
    groups = raw.execute("SELECT id, name, instructions FROM chat_groups").fetchall()
    columns = {row[1] for row in raw.execute("PRAGMA table_info(sessions)").fetchall()}
    raw.close()

    assert groups == [("grp-1", "营销", "只看中文")]
    # 旧表名不再留兼容视图：列名已经变了，视图保护不到旧镜像。
    assert objects == {"chat_groups": "table"}
    assert "chat_group_id" in columns
    assert "chat_project_id" not in columns


def test_existing_chat_projects_view_is_dropped(tmp_path: Path) -> None:
    """已经升过级的库上那个只读视图要被清掉，而不是继续留着。"""
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "CREATE TABLE chat_groups ("
        "id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, "
        "instructions TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
    )
    raw.execute("CREATE VIEW chat_projects AS SELECT * FROM chat_groups")
    raw.commit()
    raw.close()

    SessionIndex(tmp_path)

    raw = sqlite3.connect(tmp_path / ".sessions.db")
    objects = dict(
        raw.execute(
            "SELECT name, type FROM sqlite_master WHERE name = 'chat_projects'"
        ).fetchall()
    )
    raw.close()

    assert objects == {}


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


def test_chat_group_initiator_column_preserves_existing_groups(tmp_path: Path) -> None:
    from blade_agent.host.sessions.chat_groups import ChatGroupStore

    raw = _create_legacy_sessions_table(tmp_path / ".sessions.db")
    raw.execute(
        "CREATE TABLE chat_groups (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, "
        "name TEXT NOT NULL, instructions TEXT NOT NULL DEFAULT '', "
        "created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
    )
    raw.execute(
        "INSERT INTO chat_groups VALUES "
        "('old', 'user', '已有文件夹', '', '2026-09-22T00:00:00Z', '2026-09-22T00:00:00Z')"
    )
    raw.commit()
    raw.close()
    SessionIndex(tmp_path)
    store = ChatGroupStore(tmp_path)
    assert store.get("old", "user").initiator is None
    created = store.create("user", "SDK 文件夹", initiator="sdk")
    SessionIndex(tmp_path)
    assert store.get(created.id, "user").initiator == "sdk"
    assert store.get("old", "user").name == "已有文件夹"


def test_sqlite_group_upgrade_has_one_owner_with_stale_marker(tmp_path: Path, monkeypatch) -> None:
    from concurrent.futures import ThreadPoolExecutor
    import threading
    from blade_agent.host import db, worker_roles, _legacy_sqlite

    path = tmp_path / ".sessions.db"
    db.get_sessionmaker(path)
    db.dispose_all()
    with sqlite3.connect(path) as connection:
        connection.execute("ALTER TABLE chat_groups DROP COLUMN initiator")
        connection.execute("DROP TABLE alembic_version")
    marker = worker_roles._marker_path(tmp_path, "sqlite-alembic-schema")
    marker.write_text('{"fingerprint":"old-head","path":"stale"}')
    waiting = threading.Event()
    prepared_by = []
    bootstrap = _legacy_sqlite.legacy_sqlite_bootstrap
    read_marker = worker_roles._read_marker
    def tracked_bootstrap(connection, host_id):
        prepared_by.append(threading.get_ident())
        bootstrap(connection, host_id)
    def tracked_marker(path):
        waiting.set()
        return read_marker(path)
    monkeypatch.setattr(_legacy_sqlite, "legacy_sqlite_bootstrap", tracked_bootstrap)
    monkeypatch.setattr(worker_roles, "is_multi_worker", lambda: True)
    owner_thread = threading.get_ident()
    monkeypatch.setattr(worker_roles, "is_daemon_worker", lambda: threading.get_ident() == owner_thread)
    monkeypatch.setattr(worker_roles, "_POLL_SECONDS", .001)
    monkeypatch.setattr(worker_roles, "_read_marker", tracked_marker)
    with ThreadPoolExecutor(max_workers=3) as pool:
        peers = [pool.submit(db.prepare_sqlite_schema, path) for _ in range(3)]
        assert waiting.wait(timeout=2)
        db.prepare_sqlite_schema(path)
        for peer in peers:
            peer.result(timeout=5)
    assert len(prepared_by) == 1
    with sqlite3.connect(path) as connection:
        assert "initiator" in {row[1] for row in connection.execute("PRAGMA table_info(chat_groups)")}


def test_sqlite_group_upgrade_serializes_concurrent_fallbacks(tmp_path: Path, monkeypatch) -> None:
    from concurrent.futures import ThreadPoolExecutor
    import threading
    from blade_agent.host import db, worker_roles, _legacy_sqlite

    path = tmp_path / ".sessions.db"
    db.get_sessionmaker(path)
    db.dispose_all()
    with sqlite3.connect(path) as connection:
        connection.execute("ALTER TABLE chat_groups DROP COLUMN initiator")
        connection.execute("DROP TABLE alembic_version")
    marker = worker_roles._marker_path(tmp_path, "sqlite-alembic-schema")
    marker.write_text('{"fingerprint":"old-head","path":"stale"}')
    waiting = threading.Event()
    prepared_by = []
    bootstrap = _legacy_sqlite.legacy_sqlite_bootstrap
    read_marker = worker_roles._read_marker
    def tracked_bootstrap(connection, host_id):
        prepared_by.append(threading.get_ident())
        bootstrap(connection, host_id)
    def tracked_marker(path):
        waiting.set()
        return read_marker(path)
    monkeypatch.setattr(_legacy_sqlite, "legacy_sqlite_bootstrap", tracked_bootstrap)
    monkeypatch.setattr(worker_roles, "is_multi_worker", lambda: True)
    monkeypatch.setattr(worker_roles, "is_daemon_worker", lambda: False)
    monkeypatch.setattr(worker_roles, "_POLL_SECONDS", .001)
    monkeypatch.setattr(worker_roles, "_read_marker", tracked_marker)
    once = worker_roles.prepare_once
    monkeypatch.setattr(worker_roles, "prepare_once", lambda **kwargs: once(**{**kwargs,"wait_seconds":0}))
    with ThreadPoolExecutor(max_workers=3) as pool:
        peers = [pool.submit(db.prepare_sqlite_schema, path) for _ in range(3)]
        for peer in peers:
            peer.result(timeout=5)
    assert len(prepared_by) == 1
    with sqlite3.connect(path) as connection:
        assert "initiator" in {row[1] for row in connection.execute("PRAGMA table_info(chat_groups)")}


@pytest.mark.parametrize("migration", ["sqlite", "sqlite-legacy-sources", "sqlite-legacy-groups", "alembic"])
def test_existing_groups_are_classified_once_from_all_members(tmp_path: Path, migration: str) -> None:
    import runpy
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from blade_agent.host.sessions.chat_groups import ChatGroupStore

    index = SessionIndex(tmp_path)
    store = ChatGroupStore(tmp_path)
    members = {
        "sdk": ["sdk", "sdk"],
        "mixed": ["sdk", "ui"],
        "unknown": ["sdk", "unknown"],
        "unset": ["sdk", None],
        "empty": [],
    }
    groups = {name: store.create("user", name) for name in members}
    for name, sources in members.items():
        for i, source in enumerate(sources):
            sid = f"{name}-{i}"
            index.create(sid, sid, user_id="user", chat_group_id=groups[name].id)
            with sqlite3.connect(tmp_path / ".sessions.db") as conn:
                conn.execute("UPDATE sessions SET initiator = ? WHERE id = ?", (source, sid))
    with index._sessionmaker.kw["bind"].begin() as conn:
        conn.exec_driver_sql("ALTER TABLE chat_groups DROP COLUMN initiator")
        if migration in {"sqlite-legacy-sources", "sqlite-legacy-groups"}:
            conn.exec_driver_sql("""INSERT INTO llm_call_metrics
                (id, session_id, loop_name, model, source, finished_at)
                SELECT id, id, 'root', 'model', initiator, updated_at FROM sessions
                WHERE initiator IN ('sdk', 'ui')""")
            conn.exec_driver_sql("ALTER TABLE sessions DROP COLUMN initiator")
        if migration == "sqlite-legacy-groups":
            from blade_agent.host.db_models import (
                ChatGroupAssetRow,
                ChatGroupMemberRow,
                ChatGroupRow,
                ChatGroupTaskRow,
            )

            # These tables did not exist in the pre-topic schema. Keeping them
            # while renaming their parent would retarget their FKs to the old
            # table, an artificial downgrade state no historical database had.
            topic_tables = (
                ChatGroupMemberRow.__table__,
                ChatGroupTaskRow.__table__,
                ChatGroupAssetRow.__table__,
            )
            for table in topic_tables:
                table.drop(conn)
            conn.exec_driver_sql(
                "DELETE FROM session_index_migrations WHERE name = 'chat-group-members-v1'"
            )
            conn.exec_driver_sql("ALTER TABLE chat_groups RENAME TO chat_projects")
            conn.exec_driver_sql("DROP INDEX idx_chat_groups_user_updated")
            conn.exec_driver_sql("ALTER TABLE sessions RENAME COLUMN chat_group_id TO chat_project_id")
            # Startup create_all creates the destination before copying old rows.
            ChatGroupRow.__table__.create(conn)
            for table in topic_tables:
                table.create(conn)
    if migration.startswith("sqlite"):
        from blade_agent.host import db
        with sqlite3.connect(tmp_path / ".sessions.db") as connection:
            connection.execute("DROP TABLE alembic_version")
        db.dispose_all()
        SessionIndex(tmp_path)
    else:
        path = Path(__file__).parents[2] / "server/alembic/versions/a2c5e8f1b403_chat_group_initiator.py"
        upgrade = runpy.run_path(str(path))["upgrade"]
        with index._sessionmaker.kw["bind"].begin() as conn:
            with Operations.context(MigrationContext.configure(conn)):
                upgrade()
    # Engine initializes the group store after SessionIndex has imported the
    # legacy rows; the store then performs the one-time owner migration.
    store = ChatGroupStore(tmp_path)
    assert {g.name: g.initiator for g in store.list("user")} == {
        "sdk": "sdk", "mixed": None, "unknown": None, "unset": None, "empty": None,
    }
    # Restart must neither reclassify an ambiguous group nor clear an SDK mark.
    with sqlite3.connect(tmp_path / ".sessions.db") as conn:
        conn.execute("UPDATE sessions SET initiator = 'sdk' WHERE chat_group_id = ?", (groups["mixed"].id,))
        conn.execute("UPDATE sessions SET initiator = 'ui' WHERE chat_group_id = ?", (groups["sdk"].id,))
    SessionIndex(tmp_path)
    assert store.get(groups["mixed"].id, "user").initiator is None
    assert store.get(groups["sdk"].id, "user").initiator == "sdk"
