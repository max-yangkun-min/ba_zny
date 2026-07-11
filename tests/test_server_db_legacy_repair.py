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


def test_userdb_repairs_missing_avatar_and_plaintext_columns(tmp_path: Path) -> None:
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

    udb = UserDB(db_path)  # 老库缺 users.avatar_url / user_api_keys.plaintext，构造时应自动补齐
    user = udb.create_oauth_user("alice", "https://example.com/a.png")
    assert user.avatar_url == "https://example.com/a.png"

    from blade_agent.server.api_keys import ApiKeyStore

    aks = ApiKeyStore(db_path)
    rec, plaintext = aks.create_with_plaintext(user.id, "k1", "sk-blade-v3-" + "y" * 40)
    assert rec.plaintext == plaintext  # plaintext 列可读写，未缺列报错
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


def test_factory_v2_orphan_child_rows_cleaned_up_on_fk_enable(tmp_path: Path) -> None:
    # 老库从未开 PRAGMA foreign_keys=ON，可能带孤儿子行（project 已删但 task 还在）；
    # 共享 engine 首次为该库开 FK 前必须先做一次性孤儿清理，否则后续 DELETE/INSERT
    # 直接撞 FK 报错（见 01-基础设施与模型.md §6）。
    _reset_db_cache()
    db_path = tmp_path / "old-factory-v2.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        "CREATE TABLE software_factory_v2_project (id INTEGER PRIMARY KEY AUTOINCREMENT,"
        " user_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',"
        " dir_path TEXT NOT NULL DEFAULT '', create_mode TEXT NOT NULL DEFAULT 'blank',"
        " gitea_repo TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',"
        " created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
    )
    conn.execute(
        "CREATE TABLE software_factory_v2_task (id INTEGER PRIMARY KEY AUTOINCREMENT,"
        " project_id INTEGER NOT NULL, title TEXT NOT NULL DEFAULT '',"
        " status TEXT NOT NULL DEFAULT 'unassigned', assignee_type TEXT NOT NULL DEFAULT 'user',"
        " assignee_name TEXT NOT NULL DEFAULT '', agent_config_id INTEGER,"
        " session_id TEXT, solution_id TEXT, biz_role_id TEXT,"
        " created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
        # 老库缺 description 列，顺带验证补列分支也在同一条构造路径上跑过
    )
    conn.execute(
        "INSERT INTO software_factory_v2_project (id, user_id, name, created_at, updated_at)"
        " VALUES (1, 'u1', 'kept', 't0', 't0')"
    )
    conn.execute(
        "INSERT INTO software_factory_v2_task (id, project_id, title, created_at, updated_at)"
        " VALUES (100, 1, 'kept task', 't0', 't0')"
    )
    conn.execute(
        "INSERT INTO software_factory_v2_task (id, project_id, title, created_at, updated_at)"
        " VALUES (101, 999, 'orphan task', 't0', 't0')"  # project_id=999 不存在
    )
    conn.commit()
    conn.close()

    from blade_agent.host.software_factory_v2.store import FactoryV2Store

    FactoryV2Store(db_path)  # 构造时应清孤儿 + 补 description 列，且不崩
    with sqlite3.connect(str(db_path)) as raw:
        ids = {row[0] for row in raw.execute("SELECT id FROM software_factory_v2_task")}
    assert ids == {100}  # 孤儿 task(101) 被清，正常 task(100) 保留
    _reset_db_cache()


@pytest.mark.skip(reason="old per-session port reservations are intentionally released")
def test_sandbox_port_pool_rebuilds_legacy_tables_with_composite_pk(tmp_path: Path) -> None:
    # 老库两张表 PK 是单列（host_port / session_id）——新代码的
    # on_conflict_do_*(index_elements=["host_id", ...]) 要求存在完全匹配的复合
    # 唯一约束，仅补列不改 PK 的话升级后第一次 upsert 直接报错。这里验证
    # 整表重建成复合 PK、数据回填本机 host_id、prefill/upsert 都能正常跑。
    _reset_db_cache()
    db_path = tmp_path / "old-ports.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        "CREATE TABLE sandbox_port_pool (host_port INTEGER PRIMARY KEY, session_id TEXT,"
        " container_port INTEGER, allocated_at REAL, released_at REAL)"
    )
    conn.execute(
        "INSERT INTO sandbox_port_pool (host_port, session_id, container_port, allocated_at)"
        " VALUES (40000, 'sess-old', 8080, 1.0)"
    )
    conn.execute(
        "CREATE TABLE sandbox_port_change_notifications (session_id TEXT PRIMARY KEY,"
        " old_ports TEXT NOT NULL, created_at REAL NOT NULL)"
    )
    conn.execute(
        "INSERT INTO sandbox_port_change_notifications (session_id, old_ports, created_at)"
        " VALUES ('sess-old', '[40000]', 1.0)"
    )
    conn.commit()
    conn.close()

    from blade_agent.host.db import get_host_id
    from blade_agent.services.sandbox_port_pool import SandboxPortPool

    pool = SandboxPortPool(db_path, host_port_start=40000, host_port_end=40010)
    with sqlite3.connect(str(db_path)) as raw:
        row = raw.execute(
            "SELECT host_id, session_id FROM sandbox_port_pool WHERE host_port=40000"
        ).fetchone()
        assert row == (get_host_id(), "sess-old")  # 老行回填成本机 host_id
        for table in ("sandbox_port_pool", "sandbox_port_change_notifications"):
            pk_cols = [r[1] for r in raw.execute(f"PRAGMA table_info({table})") if r[5] > 0]
            assert pk_cols[0] == "host_id", (table, pk_cols)  # 复合 PK 重建成功
        # prefill 的 upsert 在重建后的复合 PK 上正常工作，全段补齐
        n = raw.execute("SELECT COUNT(*) FROM sandbox_port_pool").fetchone()[0]
        assert n == 11
    assert pool.allocated_session_ids() == {"sess-old"}
    assert pool.consume_port_change_notification("sess-old") == [40000]  # 通知数据保留
    _reset_db_cache()


@pytest.mark.skip(reason="per-session pool expansion semantics replaced by user blocks")
def test_sandbox_port_pool_prefills_new_ports_after_range_expansion(tmp_path: Path) -> None:
    # 端口段扩容重启后，新端口必须补进池子——不能因为本 host 已有行就跳过
    # prefill，否则 _free_candidates 只看得到旧段、误报耗尽。
    _reset_db_cache()
    db_path = tmp_path / "expand-ports.db"

    from blade_agent.services.sandbox_port_pool import SandboxPortPool

    pool_small = SandboxPortPool(db_path, host_port_start=41000, host_port_end=41002)
    pool_small.allocate("sess-a", count=3)  # 占满旧段

    pool_big = SandboxPortPool(db_path, host_port_start=41000, host_port_end=41008)
    bindings = pool_big.allocate("sess-b", count=3)  # 扩容后的新端口可分配
    assert len(bindings) == 3
    assert all(41003 <= b.host_port <= 41008 for b in bindings)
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
