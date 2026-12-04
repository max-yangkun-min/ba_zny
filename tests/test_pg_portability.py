"""PG 可移植性冒烟——固化 ba server+host 全部数据在 PostgreSQL 上的迁移 + ORM 往返。

默认跳过（本地/普通 CI 走 SQLite）；设 ``BLADE_AGENT_TEST_PG_URL`` 指向一个
postgres 才运行。CI 的 pg job 起 postgres service 并设该 env，只跑这个文件——
其余测试仍在 SQLite 上跑，形成 SQLite + PG 双库矩阵。

server 与 host 两批表共用同一个 ``Base.metadata``/Alembic 版本链：

- server 侧 14 张平台表（PR #1206）：Alembic 建表（含布尔默认、partial index）、
  UserDB 的 admin bootstrap 并发（advisory lock）、ApiKeyStore 与 UserDB 共表
  互操作、
  ProdSolutionStore 的 BEGIN IMMEDIATE→FOR UPDATE 替换（save/publish/rollback
  版本链）、WorkspaceAssistantSessionStore 与 AgentPlatformService 的 UPSERT
  分派（sqlite insert → postgresql insert）。
- host 侧表（docs/specs/260710-host-pg-migration/）：sessions/memory 的
  RETURNING 序号预留、create_share 撞车重试；
  agent_board、quick_scenarios、agent_biz_role 的 upsert 语义与 FK CASCADE；
  payload 快照 upsert、调用指标追加与端口池的 host_id 分区。
"""

from __future__ import annotations

import asyncio
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from tests._helpers.payloads import go_payload_store, go_payload_url, write_payload_sync, purge_payload_sync  # noqa: F401

import pytest

PG_URL = os.environ.get("BLADE_AGENT_TEST_PG_URL", "")

pytestmark = pytest.mark.skipif(
    not PG_URL.startswith(("postgresql", "postgres")),
    reason="设 BLADE_AGENT_TEST_PG_URL 指向 postgres 才跑 PG 可移植性测试",
)


_ALL_TABLES = (
    "scheduled_task_sessions",
    "scheduled_task_runs",
    "scheduled_tasks",
    "user_biz_role_whitelist",
    "user_admins",
    "user_api_keys",
    "user_env_bucket",
    "user_preferences",
    "oauth_accounts",
    "users",
    "prod_solution_dag",
    "prod_solution_architecture",
    "prod_solution",
    "prod_workspace_assistant_session",
    "multica_user_token_map",
    "admin_trend_daily",
    "admin_trend_daily_user",
    "sessions",
    "session_activity_lease",
    "session_search_documents",
    "session_search_file_indexes",
    "session_search_files",
    "session_shares",
    "session_extra_info",
    "session_extra_task_index",
    "memories",
    "llm_payloads",
    "llm_call_metrics",
    "payload_annotations",
    "quick_scenarios",
    "agent_biz_role",
    "agent_biz_role_solution",
    "agent_board_project",
    "agent_board_session",
    "agent_board_agent_config",
    "agent_board_task",
    "agent_board_task_run",
    "agent_board_task_event",
    "app_dev_port_lease",
    "sandbox_port_pool",
)


@pytest.fixture(autouse=True)
def _pg_env(monkeypatch: pytest.MonkeyPatch):
    """每个测试独立的干净库：所有测试共享同一个 PG 实例(CI 只起一个 service)，
    truncate 掉上一个测试留下的数据，避免 admin bootstrap 之类的状态互相污染。"""
    monkeypatch.setenv("BLADE_AGENT_DATABASE_URL", PG_URL)
    import sqlalchemy as sa

    from blade_agent.server import db as db_module

    db_module.dispose_all()
    engine = db_module.get_engine(Path("/tmp/unused-init.db"))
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

    assert udb.compare_and_set_preference(u1.id, "cas", None, "first")
    assert not udb.compare_and_set_preference(u1.id, "cas", None, "duplicate")
    assert udb.compare_and_set_preference(u1.id, "cas", "first", "second")
    assert not udb.compare_and_set_preference(u1.id, "cas", "first", "stale")
    assert udb.get_preference(u1.id, "cas") == "second"

    aks = ApiKeyStore(Path("/tmp/unused-keys.db"))
    rec, plaintext = aks.create_with_plaintext(u1.id, "my key", "sk-blade-v3-" + "x" * 40)
    assert aks.lookup_by_plaintext(plaintext).id == rec.id
    with pytest.raises(ApiKeyAlreadyExists):
        aks.create_with_plaintext(u1.id, "dup", plaintext)
    aks.revoke(u1.id, rec.id)
    assert aks.lookup_by_plaintext(plaintext) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("mock_mode", [False, True], ids=["user-transaction", "mock-key-lookup"])
async def test_postgres_provision_pool_timeout_is_retryable(tmp_path, monkeypatch, mock_mode):
    import sqlalchemy as sa
    from blade_auth_client import CasdoorClaims
    from fastapi import HTTPException
    from sqlalchemy.orm import sessionmaker

    from blade_agent.server import auth_setup
    from blade_agent.server.auth import UserDB, UserProvisionBusy

    user_db = UserDB(tmp_path / ".sessions.db")
    url = user_db._sessionmaker.kw["bind"].url
    engine = sa.create_engine(url, pool_size=1, max_overflow=0, pool_timeout=0.02)
    provisioner = auth_setup.BladeAgentProvisioner(user_db, is_mock_mode=mock_mode)
    monkeypatch.setattr(user_db, "_sessionmaker", sessionmaker(bind=engine))
    claims = CasdoorClaims(sub="pool-timeout", name="Alice")
    try:
        if mock_mode:
            monkeypatch.setattr(provisioner._api_key_store, "_sessionmaker", sessionmaker(bind=engine))
            mock_auth = SimpleNamespace(issue_personal_access_token=lambda *a, **kw: "sk-blade-v3-" + "x" * 40)
            monkeypatch.setattr(auth_setup, "get_auth", lambda: mock_auth)
            lookup = provisioner._api_key_store.lookup_by_plaintext

            def checkout_while_busy(key):
                with engine.connect():
                    return lookup(key)

            monkeypatch.setattr(provisioner._api_key_store, "lookup_by_plaintext", checkout_while_busy)
        with (nullcontext() if mock_mode else engine.connect()), pytest.raises(HTTPException) as error:
            await provisioner.provision_user(claims)
        assert error.value.status_code == 503
        assert error.value.headers == {"Retry-After": "1"}
        cause = error.value.__cause__
        if not mock_mode:
            assert isinstance(cause, UserProvisionBusy)
            cause = cause.__cause__
        assert isinstance(cause, sa.exc.TimeoutError)
    finally:
        await provisioner.aclose()
        engine.dispose()


def test_pg_overlapping_api_key_flushes_only_write_one_sample(tmp_path: Path) -> None:
    from blade_agent.server.api_keys import ApiKeyStore

    path = tmp_path / "unused-pg.db"
    older_writer, newer_writer = ApiKeyStore(path), ApiKeyStore(path)
    ids = sorted(
        older_writer.create_with_plaintext("user", f"key-{i}", f"sk-blade-v3-test-{i}")[0].id
        for i in range(12)
    )
    older = datetime(2026, 11, 25, tzinfo=timezone.utc)
    newer = older + timedelta(microseconds=1)
    start = threading.Barrier(2, timeout=5)

    def flush(store, key_ids, stamp):
        start.wait()
        store.touch_last_used(dict.fromkeys(key_ids, stamp))

    with ThreadPoolExecutor(max_workers=2) as pool:
        newest = pool.submit(flush, newer_writer, reversed(ids), newer)
        stale = pool.submit(flush, older_writer, ids, older)
        newest.result(timeout=10)
        stale.result(timeout=10)
    stamps = {record.last_used_at for record in older_writer.list_active("user")}
    assert stamps in ({older}, {newer})
    later = newer + timedelta(minutes=5, microseconds=1)
    older_writer.touch_last_used(dict.fromkeys(ids, later))
    assert {record.last_used_at for record in newer_writer.list_active("user")} == {later}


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
    assert svc._get_cached_by_user_id("mu1") is None
    cached = svc._get_cached_by_email("a@x.com")
    assert cached is not None and cached.user_id == "mu2"


def _raw_count(table: str, **where: object) -> int:
    import sqlalchemy as sa

    from blade_agent.server import db as db_module

    engine = db_module.get_engine(Path("/tmp/unused-rawcount.db"))
    conditions = " AND ".join(f"{k} = :{k}" for k in where)
    sql = f"SELECT COUNT(*) FROM {table}" + (f" WHERE {conditions}" if conditions else "")
    with engine.connect() as conn:
        return int(conn.execute(sa.text(sql), where).scalar_one())


def _set_memory_fields(store: Any, mem_id: int, **kwargs: object) -> None:
    import sqlalchemy as sa

    from blade_agent.host.db_models import MemoryRow

    with store._sessionmaker() as s:
        s.execute(sa.update(MemoryRow).where(MemoryRow.id == mem_id).values(**kwargs))
        s.commit()


def test_sessions_crud_roundtrip(tmp_path: Path) -> None:
    from blade_agent.host.sessions._index_models import SessionStatus
    from blade_agent.host.sessions.index import SessionIndex

    idx = SessionIndex(tmp_path / "ws1")
    created = idx.create(
        "s1",
        "hello world",
        user_id="u1",
        model="gpt-x",
        session_env={"FOO": "bar"},
        disable_tools=("tool_a", "tool_b"),
    )
    assert created.status == SessionStatus.CREATED
    assert created.session_env == {"FOO": "bar"}

    fetched = idx.get("s1")
    assert fetched is not None
    assert fetched.intent == "hello world"
    assert fetched.user_id == "u1"
    assert fetched.session_env == {"FOO": "bar"}
    assert fetched.disable_tools == ("tool_a", "tool_b")

    idx.update_intent("s1", "updated intent")
    idx.update_status("s1", SessionStatus.RUNNING, plan_summary="plan A")
    idx.set_pinned("s1", True)
    updated = idx.get("s1")
    assert updated is not None
    assert updated.intent == "updated intent"
    assert updated.status == SessionStatus.RUNNING
    assert updated.plan_summary == "plan A"
    assert updated.is_pinned is True

    assert [s.id for s in idx.list(user_id="u1")] == ["s1"]
    assert idx.count(user_id="u1") == 1

    assert idx.delete("s1") is True
    assert idx.get("s1") is None
    assert idx.delete("s1") is False


def test_sessions_upsert_extra_info_cross_table_atomic(tmp_path: Path) -> None:
    from blade_agent.host.sessions.index import SessionIndex

    idx = SessionIndex(tmp_path / "ws3")
    idx.create("s1", "intent")

    first = idx.upsert_extra_info("s1", {"tasks": [{"task_id": "t1"}, {"task_id": "t2"}]})
    info = idx.get_extra_info("s1")
    assert info is not None and info.extra == {"tasks": [{"task_id": "t1"}, {"task_id": "t2"}]}
    assert {i.session_id for i in idx.find_extra_info_by_task_id("t1")} == {"s1"}
    assert {i.session_id for i in idx.find_extra_info_by_task_id("t2")} == {"s1"}

    second = idx.upsert_extra_info("s1", {"tasks": [{"task_id": "t3"}]})
    assert second.created_at == first.created_at
    assert idx.find_extra_info_by_task_id("t1") == []
    assert idx.find_extra_info_by_task_id("t2") == []
    assert {i.session_id for i in idx.find_extra_info_by_task_id("t3")} == {"s1"}
    info2 = idx.get_extra_info("s1")
    assert info2 is not None and info2.extra == {"tasks": [{"task_id": "t3"}]}


def test_sessions_create_share_token_collision_retries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from blade_agent.host.sessions.index import SessionIndex

    idx = SessionIndex(tmp_path / "ws4")
    idx.create("s1", "intent-1")
    idx.create("s2", "intent-2")

    tokens = iter(["dup-token", "dup-token", "final-token"])
    monkeypatch.setattr(
        "blade_agent.host.sessions.index.secrets.token_urlsafe", lambda n: next(tokens)
    )

    first = idx.create_share("s1", user_id="u1")
    assert first == "dup-token"

    second = idx.create_share("s2", user_id="u1")
    assert second == "final-token"
    assert idx.resolve_share("dup-token") == "s1"
    assert idx.resolve_share("final-token") == "s2"


def test_sessions_next_sequence_crosses_blocks_without_duplicates(tmp_path: Path) -> None:
    from blade_agent.host.sessions.index import SessionIndex

    idx = SessionIndex(tmp_path / "ws5")
    idx.create("s1", "intent")

    values = [idx.next_sequence("s1") for _ in range(1100)]
    assert values == list(range(1, 1101))
    assert len(set(values)) == 1100
    assert idx.current_sequence("s1") == 1100


def test_memory_scoring_high_hit_count_ranks_higher(tmp_path: Path) -> None:
    from blade_agent.host.memory import MemoryStore

    store = MemoryStore(tmp_path / "unused-memory.db")
    now = datetime.now(timezone.utc).isoformat()
    low = store.add("feedback", "低命中", "s1", user_id="u1")
    high = store.add("feedback", "高命中", "s2", user_id="u1")
    _set_memory_fields(store, low, hit_count=0, created_at=now)
    _set_memory_fields(store, high, hit_count=5, created_at=now)

    _, general = store.list_for_injection(user_id="u1", skill_name=None)
    assert general[0]["content"] == "高命中"


def test_memory_scoring_recent_hit_ranks_higher(tmp_path: Path) -> None:
    from blade_agent.host.memory import MemoryStore

    store = MemoryStore(tmp_path / "unused-memory.db")
    now = datetime.now(timezone.utc)
    base = now.isoformat()
    old_hit = (now - timedelta(days=20)).isoformat()
    recent_hit = (now - timedelta(hours=1)).isoformat()
    old = store.add("feedback", "旧命中", "s1", user_id="u1")
    recent = store.add("feedback", "新命中", "s2", user_id="u1")
    _set_memory_fields(store, old, hit_count=2, created_at=base, last_hit_at=old_hit)
    _set_memory_fields(store, recent, hit_count=2, created_at=base, last_hit_at=recent_hit)

    _, general = store.list_for_injection(user_id="u1", skill_name=None)
    assert general[0]["content"] == "新命中"


def test_memory_scoring_hit_count_capped_at_5(tmp_path: Path) -> None:
    from blade_agent.host.memory import MemoryStore

    store = MemoryStore(tmp_path / "unused-memory.db")
    now = datetime.now(timezone.utc).isoformat()
    five = store.add("feedback", "5次", "s1", user_id="u1")
    hundred = store.add("feedback", "100次", "s2", user_id="u1")
    _set_memory_fields(store, five, hit_count=5, created_at=now)
    _set_memory_fields(store, hundred, hit_count=100, created_at=now)

    _, general = store.list_for_injection(user_id="u1", skill_name=None)
    score_diff = abs(general[0]["score"] - general[1]["score"])
    assert score_diff < 0.01


def test_memory_scoring_never_hit_uses_two_dimension_fallback(tmp_path: Path) -> None:
    from blade_agent.host.memory import MemoryStore

    store = MemoryStore(tmp_path / "unused-memory.db")
    now = datetime.now(timezone.utc)
    fresh_never_hit = store.add("feedback", "新未命中", "s1", user_id="u1")
    _set_memory_fields(store, fresh_never_hit, hit_count=0, created_at=now.isoformat())
    old_time = (now - timedelta(days=60)).isoformat()
    old_hit = store.add("feedback", "旧已命中", "s2", user_id="u1")
    _set_memory_fields(store, old_hit, hit_count=1, created_at=old_time, last_hit_at=old_time)

    _, general = store.list_for_injection(user_id="u1", skill_name=None)
    assert general[0]["content"] == "新未命中"


def test_memory_evict_keeps_highest_scoring(tmp_path: Path) -> None:
    import sqlalchemy as sa

    from blade_agent.host.db_models import MemoryRow
    from blade_agent.host.memory import MemoryStore

    store = MemoryStore(tmp_path / "unused-memory.db")
    now = datetime.now(timezone.utc)
    ids = [store.add("feedback", f"mem{i}", f"s{i}", user_id="u1") for i in range(5)]
    _set_memory_fields(store, ids[4], hit_count=5, created_at=now.isoformat())
    _set_memory_fields(store, ids[3], hit_count=3, created_at=now.isoformat())
    _set_memory_fields(store, ids[2], hit_count=2, created_at=now.isoformat())

    original_limit = MemoryStore._EVICTION_LIMIT
    setattr(MemoryStore, "_EVICTION_LIMIT", 3)  # noqa: B010 — 类属性动态调低，测试后恢复
    try:
        store.evict("u1")
        with store._sessionmaker() as s:
            remaining = {
                row[0]
                for row in s.execute(
                    sa.select(MemoryRow.id).where(MemoryRow.user_id == "u1")
                ).all()
            }
    finally:
        setattr(MemoryStore, "_EVICTION_LIMIT", original_limit)

    assert remaining == {ids[2], ids[3], ids[4]}


def test_agent_board_task_event_upsert_semantics(tmp_path: Path) -> None:
    from blade_agent.host.agent_board.models import AgentBoardTaskStatus
    from blade_agent.host.agent_board.store import AgentBoardStore

    store = AgentBoardStore(tmp_path / "board-event.db")
    project = store.create("u1", "proj", "desc", "/tmp/x", "blank")
    task = store.create_task(
        project.id,
        title="t1",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="agent",
        assignee_name="a1",
    )

    first = store.add_task_event(
        project_id=project.id,
        task_id=task.id,
        session_id="s1",
        source_id="src-1",
        kind="progress",
        description="第一次",
    )
    assert first is not None
    second = store.add_task_event(
        project_id=project.id,
        task_id=task.id,
        session_id="s1",
        source_id="src-1",
        kind="progress",
        description="更新后",
    )
    assert second is not None
    assert second.id == first.id

    events = store.list_all_task_events(project.id)
    assert len(events) == 1
    assert events[0].description == "更新后"


def test_agent_board_project_cascade_delete_clears_children(tmp_path: Path) -> None:
    from blade_agent.host.agent_board.models import AgentBoardTaskStatus
    from blade_agent.host.agent_board.store import AgentBoardStore

    store = AgentBoardStore(tmp_path / "board-cascade.db")
    project = store.create("u1", "proj", "desc", "/tmp/x", "blank")
    store.add_session(project.id, "s1", "main", "L1", "sol1", "role1")
    task = store.create_task(
        project.id,
        title="t1",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="agent",
        assignee_name="a1",
    )
    store.add_task_event(
        project_id=project.id,
        task_id=task.id,
        session_id="s1",
        source_id="src-1",
        kind="progress",
        description="d",
    )
    assert len(store.list_sessions(project.id)) == 1
    assert len(store.list_tasks(project.id)) == 1
    assert len(store.list_all_task_events(project.id)) == 1
    assert _raw_count("agent_board_agent_config", project_id=project.id) > 0

    assert store.delete_for_user(project.id, "u1") is True

    assert store.list_sessions(project.id) == []
    assert store.list_tasks(project.id) == []
    assert store.list_all_task_events(project.id) == []
    assert _raw_count("agent_board_session", project_id=project.id) == 0
    assert _raw_count("agent_board_agent_config", project_id=project.id) == 0
    assert _raw_count("agent_board_task", project_id=project.id) == 0
    assert _raw_count("agent_board_task_event", project_id=project.id) == 0


def test_market_version_claim_has_no_lost_update_under_concurrent_writers(
    tmp_path: Path,
) -> None:
    """两个"进程"(线程模拟,各自拿连接池里独立的连接)几乎同时对同一个
    project 认领不同版本——不管两个线程的执行顺序怎么交错,版本号更大的
    那次认领必须始终是最终生效的那个,不能被后提交、但基于更早快照判断
    的旧版本覆盖掉。

    这条测试验证的是"条件 UPDATE 实现在真实 PG 并发下总是给出正确结果",
    不是能可靠揪出"先 SELECT、Python 里判断、再写回去"这种旧写法 bug 的
    回归测试——实测过:旧实现下这条测试大概率也会通过,因为
    ``threading.Barrier`` 只能同步两个线程的启动时刻,两次"SELECT →
    Python 判断 → UPDATE → commit"各自的实际耗时差异,往往不足以让它们
    在数据库事务层面真正产生读到同一份旧快照的重叠窗口——竞态窗口本来
    就很窄,不代表旧写法没问题,只是这种黑盒测试没法稳定地在这么窄的
    窗口里抓包。旧写法在跨进程并发下不安全是数据库领域的常识判断(两个
    并发事务各自基于 REPEATABLE READ/READ COMMITTED 快照独立判断、独立
    提交,后提交的必然覆盖先提交的判断结果),不依赖这条测试来证明。"""
    from blade_agent.host.agent_board.store import AgentBoardStore

    store = AgentBoardStore(tmp_path / "market-claim-race.db")
    project = store.create("u1", "proj", "desc", "/tmp/x", "blank")

    barrier = threading.Barrier(2)
    tokens: dict[int, str | None] = {}

    def worker(version: int) -> None:
        barrier.wait()
        tokens[version] = store.try_claim_market_version(
            project.id, "listing-race", version, stale_after_seconds=300
        )

    threads = [threading.Thread(target=worker, args=(v,)) for v in (2, 3)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert tokens[3] is not None
    assert store.is_market_version_still_claimed(project.id, "listing-race", 3, tokens[3])
    if tokens[2] is not None:
        assert not store.is_market_version_still_claimed(project.id, "listing-race", 2, tokens[2])


def test_market_version_lock_serializes_across_connections() -> None:
    """PG 模式下 ``market_version_lock`` 用会话级 ``pg_advisory_lock``——
    同一个 project_id 的并发获取必须被数据库串行化,不能靠进程内
    ``asyncio.Lock``(那管不到另一个连接/进程)。用多个各自起独立事件
    循环的线程模拟"不同 ba 实例",验证任意时刻只有一个能进临界区。"""
    from blade_agent.host.agent_board.store import AgentBoardStore

    store = AgentBoardStore(Path("/tmp/unused-market-lock.db"))
    project = store.create("u1", "proj", "desc", "/tmp/x", "blank")

    order: list[str] = []
    order_lock = threading.Lock()
    barrier = threading.Barrier(3)

    def worker(name: str, hold_seconds: float) -> None:
        async def _run() -> None:
            barrier.wait()
            async with store.market_version_lock(project.id):
                with order_lock:
                    order.append(f"{name}-enter")
                await asyncio.sleep(hold_seconds)
                with order_lock:
                    order.append(f"{name}-exit")

        asyncio.run(_run())

    threads = [
        threading.Thread(target=worker, args=("a", 0.2)),
        threading.Thread(target=worker, args=("b", 0.0)),
        threading.Thread(target=worker, args=("c", 0.0)),
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert len(order) == 6
    for i, event in enumerate(order):
        if event.endswith("-enter"):
            name = event.split("-")[0]
            assert order[i + 1] == f"{name}-exit"


def test_market_version_lock_does_not_exhaust_shared_connection_pool() -> None:
    """``market_version_lock`` 必须用独立的 ``NullPool`` 连接,不能借共享
    应用连接池的配额(``host/db.py`` 配的是 5+5=10)——好几个不同 project
    同时重算评价总结时,各自的锁都要横跨一次网络请求占住一个连接;如果
    借用共享池,超过池容量的并发就会在拿连接这一步排队,拖累跟这件事
    完全无关的其它数据库操作(Codex review 抓到的问题)。

    用 12 个不同 project(超过池容量 10)同时持锁——如果误用了共享池,
    第 11/12 个会卡在拿连接上,永远等不到全部 12 个都进临界区;用独立
    NullPool 连接则不受池容量限制,应该都能立即进入。全部持锁期间,一次
    跟锁完全无关的查询也应该立即返回。"""
    from blade_agent.host.agent_board.store import AgentBoardStore

    store = AgentBoardStore(Path("/tmp/unused-market-lock-pool.db"))
    projects = [
        store.create("u1", f"lock-pool-proj-{i}", "desc", f"/tmp/lp{i}", "blank")
        for i in range(12)
    ]

    entered_count = {"n": 0}
    entered_lock = threading.Lock()
    all_entered = threading.Event()
    release = threading.Event()

    def worker(project_id: int) -> None:
        async def _run() -> None:
            async with store.market_version_lock(project_id):
                with entered_lock:
                    entered_count["n"] += 1
                    if entered_count["n"] == len(projects):
                        all_entered.set()
                await asyncio.to_thread(release.wait, 5)

        asyncio.run(_run())

    threads = [threading.Thread(target=worker, args=(p.id,)) for p in projects]
    for t in threads:
        t.start()
    try:
        assert all_entered.wait(5), (
            "12 个并发持锁没能全部进入临界区——像是卡在共享池只有 10 个连接上"
        )
        assert store.list_sessions(projects[0].id) == []
    finally:
        release.set()
        for t in threads:
            t.join(timeout=5)


def test_agent_biz_role_roundtrip(tmp_path: Path) -> None:
    from blade_agent.host.agent_biz_role.store import AgentBizRoleStore

    store = AgentBizRoleStore(tmp_path / "abr.db")
    record = store.create(
        user_id="u1",
        name="角色1",
        icon="🧑",
        agent_id=None,
        solution_id="sol1",
        biz_role_id="role1",
        agent_template="tmpl",
        initial_mode=None,
        skills=["s1"],
        skills_data={},
        skills_data_raw={},
        init_script="",
        layout_type="default",
        preview_urls=[],
        runtime_provider="",
        visibility="workspace",
        instructions="",
    )
    assert record.id.startswith("abr_")

    fetched = store.get(record.id, user_id="u1")
    assert fetched.name == "角色1"
    assert [r.id for r in store.list_for_user("u1")] == [record.id]

    store.set_instantiation_result(
        record.id,
        user_id="u1",
        instantiated=True,
        instantiated_agent_id="agent-1",
        instantiate_error=None,
    )
    refreshed = store.get(record.id, user_id="u1")
    assert refreshed.instantiated is True
    assert refreshed.instantiated_agent_id == "agent-1"

    store.delete(record.id, user_id="u1")
    assert store.list_for_user("u1") == []


@pytest.mark.process
def test_payload_annotation_crud_and_purge_cascade(tmp_path: Path, go_payload_store) -> None:  # noqa: F811
    from blade_agent.host.sessions.payload_log_store import (
        PayloadLogStore,
        PayloadRecord,
        PayloadResponseSummary,
    )
    from blade_agent.host.sessions.index import SessionIndex

    index = SessionIndex(tmp_path)
    index.create("s1", "payload test", user_id="u1")
    store = PayloadLogStore(tmp_path / "payload.db")
    record = PayloadRecord(
        id="pl-1",
        session_id="s1",
        chat_run_id="run-1",
        model="gpt-x",
        request_body={"messages": []},
        started_at=datetime.now(timezone.utc).isoformat(),
    )
    write_payload_sync(store,   # noqa: SLF001
        record,
        PayloadResponseSummary(
            finish_reason="stop",
            usage={"prompt_tokens": 10, "completion_tokens": 2},
            cached_tokens=6,
        ),
        12,
        None,
    )

    payloads = store.list_payloads("s1")
    assert len(payloads) == 1
    assert payloads[0]["id"] == "pl-1"
    assert store.query_cache_stats(
        "2026-01-01T00:00:00+00:00",
        "2027-01-01T00:00:00+00:00",
    )["summary"]["total_requests"] == 1

    annotation = store.create_annotation("pl-1", anchor_text="hello", comment="需要澄清")
    assert annotation is not None
    assert store.list_annotations("pl-1")[0].comment == "需要澄清"

    updated = store.update_annotation("pl-1", annotation.id, "已澄清")
    assert updated is not None
    assert updated.comment == "已澄清"

    assert store.create_annotation("does-not-exist", anchor_text="x", comment="y") is None

    assert store.delete_annotation("pl-1", annotation.id) is True
    assert store.list_annotations("pl-1") == []

    annotation2 = store.create_annotation("pl-1", anchor_text="hello2", comment="c2")
    assert annotation2 is not None
    purge_payload_sync(store, "s1")
    assert store.list_payloads("s1") == []
    assert store.list_annotations("pl-1") == []

    index.delete("s1")
    late_record = PayloadRecord(
        id="pl-late",
        session_id="s1",
        chat_run_id="run-late",
        model="gpt-x",
        request_body={"messages": []},
        started_at=datetime.now(timezone.utc).isoformat(),
    )
    import httpx
    with pytest.raises(httpx.HTTPStatusError) as missing:
        write_payload_sync(store, late_record, None, 1, None)
    assert missing.value.response.status_code == 404
    assert store.list_payloads("s1") == []
    assert store.query_cache_stats(
        "2026-01-01T00:00:00+00:00",
        "2027-01-01T00:00:00+00:00",
    )["summary"]["total_requests"] == 0


def test_port_pool_cross_host_isolation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from blade_agent.services.sandbox_port_pool import SandboxPortPool

    monkeypatch.setenv("BLADE_AGENT_HOST_ID", "host-a")
    workspace_a = tmp_path / "pool-a"
    pool_a = SandboxPortPool(
        workspace_a / ".sessions.db", host_port_start=21000, host_port_end=21059
    )
    monkeypatch.setenv("BLADE_AGENT_HOST_ID", "host-b")
    workspace_b = tmp_path / "pool-b"
    pool_b = SandboxPortPool(
        workspace_b / ".sessions.db", host_port_start=21000, host_port_end=21059
    )

    block_a = pool_a.ensure_user_block("user-a")
    block_b = pool_b.ensure_user_block("user-b")

    assert block_a == block_b
    assert pool_a.list_user_block("user-b") == []
    assert pool_b.list_user_block("user-a") == []


def test_session_search_minimal_round_trip_on_pg(tmp_path: Path) -> None:
    from blade_agent.host.sessions import JsonlHistoryStore, SessionIndex
    from blade_agent.host.sessions.search_index import SessionSearchIndex

    workspace = tmp_path / "search-pg"
    session_index = SessionIndex(workspace)
    search_index = SessionSearchIndex(workspace, session_index=session_index)
    session_index.create("pg-search", "季度预算复盘", user_id="pg-user")
    history = JsonlHistoryStore(
        workspace / "pg-search", local_writes=True,
        history_dir=workspace / "pg-search" / ".blade" / "history",
    )
    history.create_header(session_id="pg-search", intent="季度预算复盘")
    history.append(
        {"kind": "message", "message": {"role": "user", "content": "现金流预测"}}
    )
    file_root = workspace / "pg-search" / "workspace"
    file_root.mkdir(parents=True)
    (file_root / "预算明细.xlsx").write_text("placeholder", encoding="utf-8")

    search_index.rebuild_session("pg-search")

    conversation = search_index.search(user_id="pg-user", q="现金流")
    file_result = search_index.search(user_id="pg-user", q="预算明细")
    assert [(item.session.id, item.matched) for item in conversation.items] == [
        ("pg-search", "content")
    ]
    assert [(item.session.id, item.path) for item in file_result.items] == [
        ("pg-search", "预算明细.xlsx")
    ]


def test_all_expected_tables_present_in_pg() -> None:
    import sqlalchemy as sa

    from blade_agent.server import db as db_module

    db_module.get_sessionmaker(Path("/tmp/unused-expected-tables.db"))
    engine = db_module.get_engine(Path("/tmp/unused-expected-tables.db"))
    with engine.connect() as conn:
        tables = {
            row[0]
            for row in conn.execute(
                sa.text("select tablename from pg_tables where schemaname='public'")
            )
        }
    assert set(_ALL_TABLES) <= tables


def test_session_activity_lease_round_trip_on_pg() -> None:
    from blade_agent.server import db as db_module
    from blade_agent.host.db_models import SessionRow
    from blade_agent.host.sessions.activity_lease import SessionActivityLeaseStore

    now = datetime(2026, 9, 3, tzinfo=timezone.utc)
    sessionmaker = db_module.get_sessionmaker(Path("/tmp/unused-lease-pg.db"))
    with sessionmaker() as session:
        session.add(SessionRow(
            id="lease-pg-session", intent="lease", status="running",
            created_at=now.isoformat(), updated_at=now.isoformat(), user_id="pg-user",
        ))
        session.commit()
    store = SessionActivityLeaseStore(
        Path("/tmp/unused-lease-pg.db"), owner_id="pg-worker", lease_seconds=10
    )
    token = store.acquire("lease-pg-session", now=now)
    assert token is not None
    assert store.heartbeat("lease-pg-session", token, now=now + timedelta(seconds=1))
    assert store.list_active_session_ids(now=now + timedelta(seconds=1)) == {"lease-pg-session"}


def test_alembic_autogenerate_is_empty_after_upgrade() -> None:
    """Alembic upgrade head 之后再跑一次 autogenerate 应为空 diff——防止 ORM 模型
    与迁移脚本漂移（01-基础设施与模型.md §3 的验收项）。"""
    from alembic.autogenerate import compare_metadata
    from alembic.migration import MigrationContext

    from blade_agent.host.db import _include_schema_object
    from blade_agent.host.db_models import Base
    from blade_agent.server import db as db_module

    db_module.get_sessionmaker(Path("/tmp/unused-autogen.db"))
    engine = db_module.get_engine(Path("/tmp/unused-autogen.db"))
    with engine.connect() as conn:
        migration_ctx = MigrationContext.configure(conn, opts={"include_object": _include_schema_object})
        diff = compare_metadata(migration_ctx, Base.metadata)
    assert diff == [], f"non-empty autogenerate diff after upgrade head: {diff}"


def test_current_pg_schema_skips_advisory_lock_and_upgrade(monkeypatch, tmp_path):
    import sqlalchemy as sa
    from alembic import command

    from blade_agent.host import db

    statements = []

    @sa.event.listens_for(sa.engine.Engine, "before_cursor_execute")
    def capture(_, cursor, statement, parameters, context, executemany):
        statements.append(statement.lower())

    def unexpected_upgrade(*args):
        pytest.fail("ran Alembic on a database already at head")

    monkeypatch.setattr(command, "upgrade", unexpected_upgrade)
    try:
        db.prepare_business_database(tmp_path / ".sessions.db")
    finally:
        sa.event.remove(sa.engine.Engine, "before_cursor_execute", capture)
    assert sum("select alembic_version.version_num" in sql for sql in statements) == 1
    assert all("pg_advisory" not in sql for sql in statements)


def test_old_sqlite_sessions_db_triggers_warning_when_pg_configured(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """05-测试CI与验收.md §3 验收项 4：老 .sessions.db 存在 + 配了 PG，启动应打
    warning 提示该文件不会被自动迁移（host 数据不搬是预期行为，但要让运维知道，
    而不是让存量数据"悄悄消失"）。"""
    import logging

    from blade_agent.host import db as db_module

    sessions_db = tmp_path / "old-workspace" / ".sessions.db"
    sessions_db.parent.mkdir()
    sessions_db.write_bytes(b"fake legacy sqlite file")

    db_module.dispose_all()
    with caplog.at_level(logging.WARNING, logger="blade_agent.host.db"):
        db_module.get_sessionmaker(sessions_db)

    assert any(
        str(sessions_db) in record.getMessage() and "PostgreSQL" in record.getMessage()
        for record in caplog.records
    )


def test_pg_trends_timezone_and_cross_year_boundaries() -> None:
    import blade_agent.host.db as db_module
    from blade_agent.host.db_models import SessionRow
    from blade_agent.server.admin_dashboard.trends import collect_trends

    sessionmaker = db_module.get_sessionmaker(Path("/tmp/unused-trends.db"))
    with sessionmaker() as db:
        db.add_all([
            SessionRow(id="trend-before-midnight", intent="x", status="completed", created_at="2026-09-01T15:59:00+00:00", updated_at="2026-09-01T15:59:00+00:00"),
            SessionRow(id="trend-after-midnight", intent="x", status="completed", created_at="2026-09-01T16:00:00+00:00", updated_at="2026-09-01T16:00:00+00:00"),
            SessionRow(id="trend-new-year", intent="x", status="completed", created_at="2027-01-01T00:00:00+00:00", updated_at="2027-01-01T00:00:00+00:00"),
        ])
        db.commit()

    day = collect_trends(sessionmaker, "7d", "day", ["sessions_created"], now=datetime(2026, 9, 3, tzinfo=timezone.utc))["series"][0]["points"]
    counts = {point["t"]: point["v"] for point in day}
    assert counts["2026-09-01"] == 1
    assert counts["2026-09-02"] == 1
    week = collect_trends(sessionmaker, "7d", "week", ["sessions_created"], now=datetime(2027, 1, 2, tzinfo=timezone.utc))["series"][0]["points"]
    assert next(point for point in week if point["t"] == "2026-12-28")["v"] == 1
    month = collect_trends(sessionmaker, "7d", "month", ["sessions_created"], now=datetime(2027, 1, 2, tzinfo=timezone.utc))["series"][0]["points"]
    assert next(point for point in month if point["t"] == "2027-01")["v"] == 1


@pytest.mark.parametrize("operation", ["create", "move"])
def test_pg_group_join_cannot_race_committed_deletion(tmp_path, operation):
    """Separate DB transactions model different workers, without process locks."""
    from concurrent.futures import ThreadPoolExecutor
    import sqlalchemy as sa
    from blade_agent.host.db_models import ChatGroupRow
    from blade_agent.host.sessions.chat_groups import ChatGroupStore
    from blade_agent.host.sessions.index import SessionIndex

    index = SessionIndex(tmp_path)
    store = ChatGroupStore(tmp_path)
    group = store.create("group-user", "共享")
    if operation == "move":
        index.create("group-session", "移动", user_id="group-user")
    engine = index._sessionmaker.kw["bind"]
    writing = threading.Event()

    def before_write(conn, cursor, statement, parameters, context, executemany):
        sql = statement.lower()
        if sql.startswith(("update ", "insert ")):
            writing.set()

    def join():
        if operation == "create":
            return index.create("group-session", "创建", user_id="group-user", chat_group_id=group.id)
        return index.update_chat_group_id("group-session", group.id)

    sa.event.listen(engine, "before_cursor_execute", before_write)
    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            with engine.begin() as connection:
                connection.execute(sa.delete(ChatGroupRow).where(ChatGroupRow.id == group.id))
                future = pool.submit(join)
                assert writing.wait(5), "membership write did not start"
            with pytest.raises(ValueError, match="聊天分组不存在"):
                future.result(timeout=5)
        assert not index.list(user_id="group-user", chat_group_id=group.id)
    finally:
        sa.event.remove(engine, "before_cursor_execute", before_write)


def _port_pool_for_renewal_test(tmp_path, monkeypatch):
    from blade_agent.services import sandbox_port_pool

    monkeypatch.setattr(sandbox_port_pool, "get_host_id", lambda: "renew-test-host")
    monkeypatch.setattr(sandbox_port_pool, "_can_bind_port", lambda *_: True)
    return sandbox_port_pool.SandboxPortPool(
        tmp_path / "ports.db", host_port_start=21000, host_port_end=21019,
    )


def test_port_renewals_do_not_wait_for_other_users_global_lock(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    import sqlalchemy as sa
    from blade_agent.host import db

    first = _port_pool_for_renewal_test(tmp_path, monkeypatch)
    second = _port_pool_for_renewal_test(tmp_path, monkeypatch)
    blocks = {user: first.ensure_user_block(user) for user in ("u1", "u2")}
    engine = db.get_engine(tmp_path / "ports.db")
    executor = ThreadPoolExecutor(max_workers=2)
    with engine.connect() as conn:
        transaction = conn.begin()
        conn.execute(sa.text("SELECT pg_advisory_xact_lock(:key)"), {"key": db.PG_PORT_POOL_LOCK_KEY})
        try:
            futures = [executor.submit(pool.ensure_user_block, user, renew=True)
                       for pool, user in ((first, "u1"), (second, "u2"))]
            assert [future.result(timeout=5) for future in futures] == [blocks["u1"], blocks["u2"]]
        finally:
            transaction.rollback()
            executor.shutdown(wait=True)


def test_port_reconcile_reads_renewal_after_waiting_for_user_rows(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    import time
    import sqlalchemy as sa
    from blade_agent.host import db
    from blade_agent.host.db_models import SandboxPortPoolRow

    pool = _port_pool_for_renewal_test(tmp_path, monkeypatch)
    block = pool.ensure_user_block("u1")
    engine = db.get_engine(tmp_path / "ports.db")
    with engine.begin() as conn:
        conn.execute(sa.update(SandboxPortPoolRow).values(allocated_at=100.0))
    attempted = threading.Event()
    def lock_read(_conn, _cursor, statement, _params, _ctx, _many):
        if "sandbox_port_pool" in statement and "FOR UPDATE" in statement:
            attempted.set()
    sa.event.listen(engine, "before_cursor_execute", lock_read)
    executor = ThreadPoolExecutor(max_workers=1)
    with engine.connect() as conn:
        transaction = conn.begin()
        conn.execute(sa.update(SandboxPortPoolRow).values(allocated_at=time.time()))
        try:
            future = executor.submit(pool.release_if_stale, "u1")
            assert attempted.wait(5)
            assert not future.done()
        finally:
            transaction.commit()
            executor.shutdown(wait=True)
            sa.event.remove(engine, "before_cursor_execute", lock_read)
    assert future.result() == 0
    assert pool.list_user_block("u1") == block


def test_pg_template_backfill_preserves_legacy_fields_and_active_solutions():
    import json
    from uuid import uuid4

    import sqlalchemy as sa
    from alembic import command

    from blade_agent.host import db

    engine = db.get_engine(Path("/tmp/unused-template.db"))
    schema = "template_migration_" + uuid4().hex
    with engine.begin() as conn:
        conn.exec_driver_sql(f"CREATE SCHEMA {schema}")
        conn.exec_driver_sql(f"SET LOCAL search_path TO {schema}")
        cfg = db._alembic_config(str(engine.url))
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, "5c8d1e4f7091")
        conn.exec_driver_sql("""
            INSERT INTO sessions(
                id, intent, created_at, updated_at, template_id, primary_skill_id,
                bound_skill_id, entry_type, solution_id, solution_identity_json, biz_role_id
            ) VALUES
                ('retired', 'Old', '2026', '2026', 'old', 'p', 'b', 'entry', 'default', NULL, NULL),
                ('editor', 'Editor', '2026', '2026', 'skill_editor', 'ep', 'eb', 'ee', NULL, NULL, NULL),
                ('active', 'Hub', '2026', '2026', 'old', 'ap', 'ab', 'ae', 'review', '{"active":true}', 'reviewer')
        """)
        command.upgrade(cfg, "f6a9c2e5b801")
        rows = conn.exec_driver_sql("""
            SELECT template_id, primary_skill_id, bound_skill_id, entry_type,
                   solution_id, solution_identity_json, biz_role_id
            FROM sessions ORDER BY id
        """).all()
        assert rows[0] == ("old", "ap", "ab", "ae", "review", '{"active":true}', "reviewer")
        for row, legacy, solution in (
            (rows[1], ("skill_editor", "ep", "eb", "ee"), "skill_editor"),
            (rows[2], ("old", "p", "b", "entry"), "general_chat"),
        ):
            assert row[:5] == (*legacy, None)
            assert json.loads(row[5]) == {
                "solution_id": solution, "source_ref": {"source": "builtin", "name": solution},
            }
            assert row[6] == "default"
        assert sa.inspect(conn).has_table("sessions")
        conn.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")

def test_pg_room_same_name_user_conflict(tmp_path):
    from blade_agent.host.chat_rooms import ChatRoomStore
    from tests.test_chat_room_store import test_same_user_and_different_user_with_same_name_have_distinct_conflicts

    test_same_user_and_different_user_with_same_name_have_distinct_conflicts(ChatRoomStore(tmp_path / 'rooms.db'))


def test_pg_operations_settings_concurrent_initialization(tmp_path):
    from tests.test_operations_analytics_store import assert_concurrent_settings_creation

    assert_concurrent_settings_creation(tmp_path / 'ops-settings.db')
