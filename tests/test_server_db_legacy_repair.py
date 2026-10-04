"""老 SQLite 库缺历史 ALTER 列时的自动补列回归测试。

这类 bug 在 bh/bos 的同款迁移里都真实出现过：ORM 化时如果忘了保留老库补列
逻辑，存量盒子升级后首次读写缺列的表会直接 ``OperationalError``。这里手工
用裸 sqlite3 构造"旧 schema"（缺列），验证各 store 构造时能自动补齐且不崩。
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest


@pytest.fixture(autouse=True)
def _sqlite_env(monkeypatch: pytest.MonkeyPatch) -> None:
    # 显式清空，防止其它测试残留的 PG env 泄漏进来影响本文件（本文件只测 SQLite 分支）。
    monkeypatch.delenv("BLADE_AGENT_DATABASE_URL", raising=False)


def _reset_db_cache() -> None:
    from blade_agent.server import db as db_module

    db_module.dispose_all()


def test_userdb_repairs_missing_avatar_plaintext_and_managed_columns(tmp_path: Path) -> None:
    _reset_db_cache()
    db_path = tmp_path / "old-auth.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        "CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL,"
        " password_hash TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)"
    )
    conn.execute(
        "CREATE TABLE user_api_keys (id TEXT PRIMARY KEY, user_id TEXT NOT NULL,"
        " name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, key_prefix TEXT NOT NULL,"
        " key_suffix TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)"
    )
    conn.commit()
    conn.close()

    from blade_agent.server.auth import UserDB

    # 老库缺 users.avatar_url / user_api_keys.plaintext / managed，构造时应自动补齐。
    udb = UserDB(db_path)
    user = udb.create_oauth_user("alice", "https://example.com/a.png")
    assert user.avatar_url == "https://example.com/a.png"

    from blade_agent.server.api_keys import ApiKeyStore

    aks = ApiKeyStore(db_path)
    rec, plaintext = aks.create_with_plaintext(user.id, "k1", "sk-blade-v3-" + "y" * 40)
    assert rec.plaintext == plaintext  # plaintext 列可读写，未缺列报错
    assert rec.managed is False
    _reset_db_cache()


def test_prod_solution_store_repairs_missing_columns_and_backfills(tmp_path: Path) -> None:
    _reset_db_cache()
    db_path = tmp_path / "old-prod.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        """
        CREATE TABLE prod_solution (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT,
            status TEXT NOT NULL DEFAULT 'draft', current_dag_version INTEGER NOT NULL DEFAULT 0,
            created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE prod_solution_dag (
            id INTEGER PRIMARY KEY AUTOINCREMENT, prod_solution_id TEXT NOT NULL,
            version INTEGER NOT NULL, nodes_json TEXT NOT NULL, edges_json TEXT NOT NULL,
            viewport_json TEXT, change_message TEXT, change_type TEXT NOT NULL,
            rollback_from_version INTEGER, is_published INTEGER NOT NULL DEFAULT 0,
            created_by TEXT NOT NULL, created_at TEXT NOT NULL,
            UNIQUE(prod_solution_id, version)
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE prod_solution_architecture (
            id INTEGER PRIMARY KEY AUTOINCREMENT, prod_solution_id TEXT NOT NULL,
            version INTEGER NOT NULL, nodes_json TEXT NOT NULL, edges_json TEXT NOT NULL,
            viewport_json TEXT, change_message TEXT, change_type TEXT NOT NULL,
            rollback_from_version INTEGER, is_published INTEGER NOT NULL DEFAULT 0,
            created_by TEXT NOT NULL, created_at TEXT NOT NULL,
            UNIQUE(prod_solution_id, version)
        )
        """
    )
    # 老库里已有一条 v1(未来我们要求它有一条自动补出的 architecture v1)
    conn.execute(
        "INSERT INTO prod_solution (id, name, status, current_dag_version, created_by,"
        " created_at, updated_at) VALUES ('ps_old1', 'Legacy', 'draft', 1, 'u1', 't0', 't0')"
    )
    conn.commit()
    conn.close()

    from blade_agent.server.prod_solution_store import ProdSolutionStore

    store = ProdSolutionStore(db_path)  # 老库缺 6 个补列 + current_architecture_version
    sol = store.get_prod_solution("ps_old1")
    assert sol["current_architecture_version"] == 1  # 自动回填成 1，而不是停留在 0
    arch = store.get_current_architecture("ps_old1")
    assert arch["version"] == 1
    assert arch["nodes"][0]["id"] == "root"  # 默认根节点回填正确
    _reset_db_cache()


def test_multica_repairs_missing_token_hash_and_last_verified_at(tmp_path: Path) -> None:
    _reset_db_cache()
    db_path = tmp_path / "old-multica.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        """
        CREATE TABLE multica_user_token_map (
            user_id TEXT PRIMARY KEY, email TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '',
            token TEXT NOT NULL DEFAULT '', pat_id TEXT NOT NULL DEFAULT '',
            token_prefix TEXT NOT NULL DEFAULT '', expires_at TEXT, last_used_at TEXT,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        )
        """
    )
    conn.commit()
    conn.close()

    from blade_agent.services.multica import AgentPlatformService

    svc = AgentPlatformService(db_path)  # 老库缺 token_hash / last_verified_at
    rec = svc._save_mapping(
        user_id="u1",
        email="a@x.com",
        name="A",
        token="tok",
        pat_id="p",
        token_prefix="tokpre",
        token_hash="h1",
        expires_at=None,
        last_used_at=None,
        last_verified_at="2026-01-01T00:00:00+00:00",
    )
    assert rec.token_hash == "h1"
    cached = svc._get_cached_by_user_id("u1")
    assert cached is not None and cached.last_verified_at == "2026-01-01T00:00:00+00:00"
    _reset_db_cache()


def test_daemon_store_repairs_missing_machine_id(tmp_path: Path) -> None:
    _reset_db_cache()


def test_daemon_store_syncs_runtime_inventory_and_marks_missing(tmp_path: Path) -> None:
    _reset_db_cache()
    db_path = tmp_path / "daemon-runtimes.db"

    from blade_agent.server.daemon_store import DaemonStore

    store = DaemonStore(db_path)
    instance = store.upsert_instance("u1", "machine-1", hostname="Mac")
    store.sync_agent_runtimes(
        instance.id,
        [{
            "id": "rt_codex",
            "provider": "codex",
            "protocol": "codex-app-server",
            "display_name": "Codex",
            "version": "codex-cli 1.2.3",
            "capabilities": {"streaming": True},
        }],
    )
    current = store.get_instance(instance.id)
    assert current is not None
    assert current.agent_runtimes[0]["status"] == "ready"

    store.sync_agent_runtimes(instance.id, [])
    current = store.get_instance(instance.id)
    assert current is not None
    assert current.agent_runtimes[0]["status"] == "unavailable"
    _reset_db_cache()
    db_path = tmp_path / "old-daemon.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        """
        CREATE TABLE daemon_instances (
            id TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
        """
    )
    conn.execute(
        "INSERT INTO daemon_instances (id, user_id, label, created_at)"
        " VALUES ('dmi_old1', 'u1', 'Legacy Mac', 't0')"
    )
    conn.commit()
    conn.close()

    from blade_agent.server.daemon_store import DaemonStore

    store = DaemonStore(db_path)
    instances = store.list_instances("u1")
    assert len(instances) == 1
    assert instances[0].machine_id == "dmi_old1"
    assert instances[0].allowed_paths == ["~/"]

    updated = store.upsert_instance("u1", "dmi_old1", hostname="new-host")
    assert updated.id == "dmi_old1"
    assert updated.label == "new-host"
    _reset_db_cache()


def test_daemon_store_handles_legacy_required_key_column(tmp_path: Path) -> None:
    _reset_db_cache()
    db_path = tmp_path / "old-daemon-key.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        """
        CREATE TABLE daemon_instances (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            key TEXT NOT NULL UNIQUE,
            machine_id TEXT NOT NULL,
            label TEXT NOT NULL,
            hostname TEXT,
            os TEXT,
            arch TEXT,
            blade_home TEXT,
            workspace TEXT,
            allowed_paths TEXT NOT NULL DEFAULT '["~/"]',
            created_at TEXT NOT NULL,
            last_seen_at TEXT,
            UNIQUE(user_id, machine_id)
        )
        """
    )
    conn.commit()
    conn.close()

    from blade_agent.server.daemon_store import DaemonStore

    store = DaemonStore(db_path)
    created = store.upsert_instance(
        "u1",
        "machine-1",
        hostname="Mac",
        os="darwin",
        arch="arm64",
        blade_home="/Users/test/.blade",
    )

    assert created.machine_id == "machine-1"
    assert created.label == "Mac"

    # 同一用户注册第二台机器：旧库 key 列带 UNIQUE，占位值必须每行唯一，否则撞约束。
    second = store.upsert_instance(
        "u1",
        "machine-2",
        hostname="Win",
        os="windows",
        arch="amd64",
        blade_home="C:\\Users\\test\\.blade",
    )
    assert second.machine_id == "machine-2"
    assert second.label == "Win"

    with sqlite3.connect(str(db_path)) as raw:
        rows = dict(
            raw.execute(
                "SELECT id, key FROM daemon_instances WHERE user_id = ?",
                ("u1",),
            ).fetchall()
        )
    # 占位 key 用各自 id，两行不相同
    assert rows[created.id] == created.id
    assert rows[second.id] == second.id
    _reset_db_cache()


def test_sandbox_port_pool_rebuilds_pre_host_id_table(tmp_path: Path) -> None:
    _reset_db_cache()
    db_path = tmp_path / "old-ports.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        "CREATE TABLE sandbox_port_pool (host_port INTEGER PRIMARY KEY, session_id TEXT,"
        " container_port INTEGER, allocated_at REAL, released_at REAL)"
    )
    conn.execute(
        "INSERT INTO sandbox_port_pool (host_port, session_id, container_port, allocated_at)"
        " VALUES (40000, 'session-old', 8080, 1.0)"
    )
    conn.commit()
    conn.close()

    from blade_agent.host.db import get_host_id
    from blade_agent.services.sandbox_port_pool import SandboxPortPool

    SandboxPortPool(db_path, host_port_start=40000, host_port_end=40010)
    with sqlite3.connect(str(db_path)) as raw:
        row = raw.execute(
            "SELECT host_id, host_port, user_id FROM sandbox_port_pool WHERE host_port=40000"
        ).fetchone()
        assert row == (get_host_id(), 40000, None)
        pk_cols = [
            item[1]
            for item in raw.execute("PRAGMA table_info(sandbox_port_pool)")
            if item[5] > 0
        ]
        assert pk_cols == ["host_id", "host_port"]
    _reset_db_cache()


def test_payload_annotations_not_null_anchor_columns_relaxed(tmp_path: Path) -> None:
    # 老库 anchor_offset/anchor_length 曾是 NOT NULL；SQLite 不支持
    # ALTER COLUMN DROP NOT NULL，只能整表重建。这里验证重建后能写入 NULL
    # 且旧数据保留。
    _reset_db_cache()
    db_path = tmp_path / "old-payload.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        "CREATE TABLE llm_payloads (id TEXT PRIMARY KEY, session_id TEXT NOT NULL,"
        " chat_run_id TEXT, seq INTEGER NOT NULL, model TEXT NOT NULL,"
        " request_body_json TEXT NOT NULL, response_summary_json TEXT, started_at TEXT NOT NULL,"
        " finished_at TEXT, duration_ms INTEGER, error TEXT, source TEXT DEFAULT 'ui',"
        " prompt_tokens INTEGER, completion_tokens INTEGER, cached_tokens INTEGER)"
    )
    conn.execute(
        "CREATE TABLE payload_annotations (id TEXT PRIMARY KEY,"
        " payload_id TEXT NOT NULL REFERENCES llm_payloads(id) ON DELETE CASCADE,"
        " session_id TEXT NOT NULL, message_index INTEGER, anchor_text TEXT NOT NULL,"
        " anchor_offset INTEGER NOT NULL, anchor_length INTEGER NOT NULL,"
        " comment TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
    )
    conn.execute(
        "INSERT INTO llm_payloads (id, session_id, seq, model, request_body_json, started_at)"
        " VALUES ('p1', 's1', 1, 'm', '{}', 't0')"
    )
    conn.execute(
        "INSERT INTO payload_annotations (id, payload_id, session_id, anchor_text,"
        " anchor_offset, anchor_length, comment, created_at, updated_at)"
        " VALUES ('a1', 'p1', 's1', 'old text', 0, 8, 'old comment', 't0', 't0')"
    )
    conn.commit()
    conn.close()

    from blade_agent.host.sessions.payload_log_store import PayloadLogStore

    store = PayloadLogStore(db_path)  # 应整表重建，旧数据保留，NOT NULL 放开
    new_annotation = store.create_annotation(
        "p1", anchor_text="new text", anchor_offset=None, anchor_length=None, comment="new"
    )
    assert new_annotation is not None  # 写 NULL 不再报 NOT NULL 违例
    with sqlite3.connect(str(db_path)) as raw:
        old_row = raw.execute(
            "SELECT anchor_text, anchor_offset FROM payload_annotations WHERE id='a1'"
        ).fetchone()
    assert old_row == ("old text", 0)  # 旧数据整表重建后原样保留
    _reset_db_cache()


def test_llm_payloads_request_body_not_null_relaxed(tmp_path: Path) -> None:
    # 老库 request_body_json 曾是 NOT NULL，而正文现在一律写 NULL。SQLite 不支持
    # ALTER COLUMN DROP NOT NULL，只能整表重建；payload_annotations 有指向本表的
    # ON DELETE CASCADE 外键，重建时若不断开外键会连带删掉用户注解。这里验证：
    # 列变成可空、旧行与注解都保留、写 NULL 不再报 NOT NULL。
    _reset_db_cache()
    db_path = tmp_path / "old-payload-body.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        "CREATE TABLE llm_payloads (id TEXT PRIMARY KEY, session_id TEXT NOT NULL,"
        " chat_run_id TEXT, seq INTEGER NOT NULL, model TEXT NOT NULL,"
        " request_body_json TEXT NOT NULL, response_summary_json TEXT, started_at TEXT NOT NULL,"
        " finished_at TEXT, duration_ms INTEGER, error TEXT, source TEXT DEFAULT 'ui',"
        " prompt_tokens INTEGER, completion_tokens INTEGER, cached_tokens INTEGER)"
    )
    conn.execute(
        "CREATE TABLE payload_annotations (id TEXT PRIMARY KEY,"
        " payload_id TEXT NOT NULL REFERENCES llm_payloads(id) ON DELETE CASCADE,"
        " session_id TEXT NOT NULL, message_index INTEGER, anchor_text TEXT NOT NULL,"
        " anchor_offset INTEGER, anchor_length INTEGER,"
        " comment TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
    )
    conn.execute(
        "INSERT INTO llm_payloads (id, session_id, seq, model, request_body_json, started_at)"
        " VALUES ('p1', 's1', 1, 'm', '{}', 't0')"
    )
    conn.execute(
        "INSERT INTO payload_annotations (id, payload_id, session_id, anchor_text,"
        " anchor_offset, anchor_length, comment, created_at, updated_at)"
        " VALUES ('a1', 'p1', 's1', 'old text', 0, 8, 'old comment', 't0', 't0')"
    )
    conn.commit()
    conn.close()

    from blade_agent.host.sessions import PayloadRecord
    from blade_agent.host.sessions.payload_log_store import PayloadLogStore

    store = PayloadLogStore(db_path)  # 应整表重建：列可空、旧数据保留

    with sqlite3.connect(str(db_path)) as raw:
        schema = raw.execute("PRAGMA table_info(llm_payloads)").fetchall()
        body = next(row for row in schema if row[1] == "request_body_json")
        assert body[3] == 0  # notnull 已放开
        assert raw.execute(
            "SELECT anchor_text FROM payload_annotations WHERE id='a1'"
        ).fetchone() == ("old text",)  # 外键未被 CASCADE 清掉
        assert raw.execute("PRAGMA foreign_key_check").fetchall() == []
        assert raw.execute(
            "SELECT request_body_json FROM llm_payloads WHERE id='p1'"
        ).fetchone() == ("{}",)  # 旧正文原样保留

    store._apply(
        "completed",
        (
            PayloadRecord(
                id="p2",
                session_id="s2",
                chat_run_id="r",
                model="m",
                request_body={"messages": [{"role": "user", "content": "hi"}]},
                started_at="2026-09-10T00:00:00+00:00",
            ),
            None,
            5,
            None,
        ),
    )
    with sqlite3.connect(str(db_path)) as raw:
        assert raw.execute(
            "SELECT request_body_json FROM llm_payloads WHERE id='p2'"
        ).fetchone() == (None,)  # 写 NULL 不再报 NOT NULL 违例
    _reset_db_cache()


def test_sessions_repairs_missing_runtime_version_columns(tmp_path: Path) -> None:
    _reset_db_cache()
    db_path = tmp_path / "old-sessions.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        "CREATE TABLE sessions (id TEXT PRIMARY KEY, intent TEXT NOT NULL,"
        " status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
    )
    conn.commit()
    conn.close()

    from blade_agent.host import db as db_module

    db_module.get_sessionmaker(db_path)
    with sqlite3.connect(str(db_path)) as raw:
        columns = {
            row[1] for row in raw.execute("PRAGMA table_info(sessions)").fetchall()
        }
        assert {"ba_version", "sandbox_version"} <= columns
        raw.execute(
            "INSERT INTO sessions "
            "(id, intent, status, created_at, updated_at, ba_version, sandbox_version) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            ("s1", "test", "created", "t0", "t0", "ba-1", "sandbox-1"),
        )
        row = raw.execute(
            "SELECT ba_version, sandbox_version FROM sessions WHERE id = ?", ("s1",)
        ).fetchone()
    assert row == ("ba-1", "sandbox-1")
    _reset_db_cache()


def test_ops_batch_repairs_missing_analysis_range_columns(tmp_path: Path) -> None:
    _reset_db_cache()
    db_path = tmp_path / "old-ops.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        "CREATE TABLE ops_batch (id TEXT PRIMARY KEY, trigger_type TEXT NOT NULL,"
        " started_at TEXT NOT NULL, finished_at TEXT,"
        " session_count INTEGER NOT NULL DEFAULT 0,"
        " status TEXT NOT NULL DEFAULT 'running', error TEXT, ba_version TEXT,"
        " sandbox_version TEXT, owner TEXT NOT NULL, heartbeat_at TEXT NOT NULL,"
        " lease_expires_at TEXT NOT NULL, lease_key TEXT UNIQUE, result_yaml TEXT,"
        " parse_error TEXT)"
    )
    conn.execute(
        "INSERT INTO ops_batch "
        "(id, trigger_type, started_at, status, owner, heartbeat_at, lease_expires_at) "
        "VALUES ('batch-1', 'manual', 't0', 'completed', 'owner-1', 't0', 't1')"
    )
    conn.commit()
    conn.close()

    from blade_agent.host.operations_analytics.store import OperationsAnalyticsStore

    store = OperationsAnalyticsStore(db_path)
    batch = store.get_batch("batch-1")
    assert batch is not None
    assert batch.analysis_start is None
    assert batch.analysis_end is None

    # Re-run startup repair instead of relying on the in-process ready cache.
    _reset_db_cache()
    store = OperationsAnalyticsStore(db_path)
    assert store.get_batch("batch-1") is not None
    with sqlite3.connect(str(db_path)) as raw:
        columns = {
            row[1] for row in raw.execute("PRAGMA table_info(ops_batch)").fetchall()
        }
    assert {"analysis_start", "analysis_end"} <= columns
    _reset_db_cache()


def test_startup_preserves_archival_quick_scenario_rows(tmp_path: Path) -> None:
    import sqlalchemy as sa
    from blade_agent.host.db_models import QuickScenario
    from blade_agent.server.app import create_app

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    db = sa.create_engine(f"sqlite:///{workspace / '.sessions.db'}")
    QuickScenario.__table__.create(db)
    with db.begin() as connection:
        connection.execute(QuickScenario.__table__.insert().values(
            user_id="archived-user", name="old card", prompt_template="{user_input}",
            init_script="touch must-not-run", created_at="old", updated_at="old",
        ))
    create_app(workspace=workspace)
    with db.connect() as connection:
        row = connection.execute(sa.select(QuickScenario.__table__)).mappings().one()
        assert row["init_script"] == "touch must-not-run"
        assert row["name"] == "old card"
    db.dispose()
