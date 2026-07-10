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
