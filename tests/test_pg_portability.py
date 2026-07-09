"""PG 可移植性冒烟——固化 ba server 平台数据在 PostgreSQL 上的迁移 + ORM 往返。

默认跳过（本地/普通 CI 走 SQLite）；设 ``BLADE_AGENT_TEST_PG_URL`` 指向一个
postgres 才运行。CI 的 pg job 起 postgres service 并设该 env，只跑这个文件——
其余测试仍在 SQLite 上跑，形成 SQLite + PG 双库矩阵。

覆盖 6 个 ORM 化 store 在 PG 上的方言敏感点：Alembic 建表（含布尔默认、partial
index）、UserDB 的 admin bootstrap 并发（advisory lock）、ApiKeyStore 与
UserDB 共表互操作、ScheduledTaskStore 的 claim_due 乐观领取 + FK CASCADE、
ProdSolutionStore 的 BEGIN IMMEDIATE→FOR UPDATE 替换（save/publish/rollback
版本链）、WorkspaceAssistantSessionStore 与 AgentPlatformService 的 UPSERT
分派（sqlite insert → postgresql insert）。
"""

from __future__ import annotations

import os
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

PG_URL = os.environ.get("BLADE_AGENT_TEST_PG_URL", "")

pytestmark = pytest.mark.skipif(
    not PG_URL.startswith(("postgresql", "postgres")),
    reason="设 BLADE_AGENT_TEST_PG_URL 指向 postgres 才跑 PG 可移植性测试",
)


_ALL_TABLES = (
    "user_biz_role_whitelist",
    "user_admins",
    "user_api_keys",
    "user_env_bucket",
    "user_preferences",
    "oauth_accounts",
    "users",
    "scheduled_task_runs",
    "scheduled_tasks",
    "prod_solution_dag",
    "prod_solution_architecture",
    "prod_solution",
    "prod_workspace_assistant_session",
    "multica_user_token_map",
)


@pytest.fixture(autouse=True)
def _pg_env(monkeypatch: pytest.MonkeyPatch):
    """每个测试独立的干净库：所有测试共享同一个 PG 实例(CI 只起一个 service)，
    truncate 掉上一个测试留下的数据，避免 admin bootstrap 之类的状态互相污染。"""
    monkeypatch.setenv("BLADE_AGENT_DATABASE_URL", PG_URL)
    import sqlalchemy as sa

    from blade_agent.server import db as db_module

    db_module.dispose_all()
    engine = db_module.get_engine(Path("/tmp/unused-init.db"))  # 触发 alembic upgrade head
    with engine.begin() as conn:
        conn.execute(sa.text(f"TRUNCATE TABLE {', '.join(_ALL_TABLES)} CASCADE"))
    yield
    db_module.dispose_all()


def test_pg_schema_and_partial_index() -> None:
    """首次 get_sessionmaker 触发 alembic upgrade head；15 张表 + partial index 齐。"""
    import sqlalchemy as sa

    from blade_agent.server import db as db_module

    db_module.get_sessionmaker(Path("/tmp/unused-schema.db"))
    engine = db_module.get_engine(Path("/tmp/unused-schema.db"))
    with engine.connect() as conn:
        tables = {
            row[0]
            for row in conn.execute(
                sa.text("select tablename from pg_tables where schemaname='public'")
            )
        }
        assert {
            "users",
            "oauth_accounts",
            "user_preferences",
            "user_env_bucket",
            "user_admins",
            "user_biz_role_whitelist",
            "user_api_keys",
            "scheduled_tasks",
            "scheduled_task_runs",
            "prod_solution",
            "prod_solution_dag",
            "prod_solution_architecture",
            "prod_workspace_assistant_session",
            "multica_user_token_map",
        } <= tables

        indexdef = conn.execute(
            sa.text(
                "select indexdef from pg_indexes where indexname='idx_user_api_keys_hash_active'"
            )
        ).scalar_one()
        assert "WHERE" in indexdef and "revoked_at IS NULL" in indexdef


def test_auth_and_api_keys_roundtrip() -> None:
    from blade_agent.server.api_keys import ApiKeyAlreadyExists, ApiKeyStore
    from blade_agent.server.auth import UserDB

    udb = UserDB(Path("/tmp/unused-auth.db"))
    u1 = udb.ensure_casdoor_user("sub-1", "alice", None)
    u1b = udb.ensure_casdoor_user("sub-1", "alice-renamed", None)
    assert u1b.id == u1.id and u1b.username == "alice-renamed"

    assert udb.ensure_admin_from_env_or_bootstrap(u1.id) is True
    assert udb.is_admin(u1.id)
    with pytest.raises(ValueError):
        udb.revoke_admin(u1.id)

    udb.set_preference(u1.id, "theme", "dark")
    udb.set_preference(u1.id, "theme", "light")
    assert udb.get_preference(u1.id, "theme") == "light"

    aks = ApiKeyStore(Path("/tmp/unused-keys.db"))
    rec, plaintext = aks.create_with_plaintext(u1.id, "my key", "sk-blade-v3-" + "x" * 40)
    assert aks.lookup_by_plaintext(plaintext).id == rec.id
    with pytest.raises(ApiKeyAlreadyExists):
        aks.create_with_plaintext(u1.id, "dup", plaintext)
    aks.revoke(u1.id, rec.id)
    assert aks.lookup_by_plaintext(plaintext) is None


def test_admin_bootstrap_concurrent_race_serializes_via_advisory_lock() -> None:
    from blade_agent.server.auth import UserDB

    udb = UserDB(Path("/tmp/unused-race.db"))
    for i in range(6):
        udb.ensure_casdoor_user(f"race-sub-{i}", f"race-user{i}", None)

    results: list[bool] = []

    def worker(i: int) -> None:
        results.append(udb.ensure_admin_from_env_or_bootstrap(f"race-sub-{i}"))

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert sum(results) == 1
    assert len(udb.list_admins()) == 1


def test_scheduled_task_claim_due_and_fk_cascade() -> None:
    from blade_agent.server.scheduled_tasks import ScheduledTaskStore

    store = ScheduledTaskStore(Path("/tmp/unused-sched.db"))
    now = datetime(2026, 5, 22, tzinfo=timezone.utc)
    task = store.create("u1", title="t1", prompt="do x", cron="* * * * *", now=now)

    due = store.list_due(now=now + timedelta(minutes=1))
    assert len(due) == 1 and due[0].id == task.id

    claimed = store.claim_due(task.id, now=now + timedelta(minutes=1))
    assert claimed is not None
    assert store.claim_due(task.id, now=now + timedelta(minutes=1)) is None

    run = store.create_run(task.id, "u1", session_id="s1")
    assert store.has_running_run(task.id) is True
    store.finish_run("u1", run.id, status="completed")
    assert store.has_running_run(task.id) is False

    store.delete("u1", task.id)
    assert store.get("u1", task.id) is None
    assert store.list_runs("u1", task.id) == []  # FK CASCADE 删掉了 runs


def test_prod_solution_version_chain() -> None:
    from blade_agent.server.prod_solution_store import DagDocument, ProdSolutionStore

    store = ProdSolutionStore(Path("/tmp/unused-prod.db"))
    sol = store.create_prod_solution(name="Sol A", description=None, user_id="u1")
    assert sol["current_dag_version"] == 1
    assert sol["current_architecture_version"] == 1

    doc = DagDocument(
        steps=[
            {"id": "start", "type": "start", "name": "S", "next": ["end"]},
            {"id": "end", "type": "end", "name": "E"},
        ],
        viewport=None,
    )
    with pytest.raises(ValueError, match="version_conflict"):
        store.save_dag(sol["id"], base_version=99, document=doc, message="x", user_id="u1")

    saved = store.save_dag(sol["id"], base_version=1, document=doc, message="save1", user_id="u1")
    assert saved["version"] == 2

    published = store.publish_dag(sol["id"], message="pub", user_id="u1")
    assert published["version"] == 3
    assert published["is_published"] is True

    rolled = store.rollback(sol["id"], from_version=1, message=None, user_id="u1")
    assert rolled["version"] == 4
    assert rolled["change_type"] == "rollback"
    assert rolled["rollback_from_version"] == 1


def test_workspace_assistant_upsert_preserves_created_at() -> None:
    from blade_agent.server.workspace_assistant_store import WorkspaceAssistantSessionStore

    store = WorkspaceAssistantSessionStore(Path("/tmp/unused-assist.db"))
    first = store.upsert_session(user_id="u1", workspace_id="w1", biz_role_id="b1", session_id="s1")
    second = store.upsert_session(user_id="u1", workspace_id="w1", biz_role_id="b1", session_id="s2")
    assert second["session_id"] == "s2"
    assert second["created_at"] == first["created_at"]


def test_multica_email_uniqueness_delete_and_upsert() -> None:
    from blade_agent.services.multica import AgentPlatformService

    svc = AgentPlatformService(Path("/tmp/unused-multica.db"))
    svc._save_mapping(
        user_id="mu1",
        email="a@x.com",
        name="Alice",
        token="tok1",
        pat_id="p1",
        token_prefix="tok1pre",
        token_hash="h1",
        expires_at=None,
        last_used_at=None,
        last_verified_at=None,
    )
    svc._save_mapping(
        user_id="mu2",
        email="a@x.com",
        name="Alice",
        token="tok2",
        pat_id="p2",
        token_prefix="tok2pre",
        token_hash="h2",
        expires_at=None,
        last_used_at=None,
        last_verified_at=None,
    )
    assert svc._get_cached_by_user_id("mu1") is None  # 旧 user_id 行被删
    cached = svc._get_cached_by_email("a@x.com")
    assert cached is not None and cached.user_id == "mu2"
