"""PG 可移植性冒烟——固化 ba server+host 全部数据在 PostgreSQL 上的迁移 + ORM 往返。

默认跳过（本地/普通 CI 走 SQLite）；设 ``BLADE_AGENT_TEST_PG_URL`` 指向一个
postgres 才运行。CI 的 pg job 起 postgres service 并设该 env，只跑这个文件——
其余测试仍在 SQLite 上跑，形成 SQLite + PG 双库矩阵。

两批表共 41 张，共用同一个 ``Base.metadata``/Alembic 版本链：

- server 侧 14 张平台表（PR #1206）：Alembic 建表（含布尔默认、partial index）、
  UserDB 的 admin bootstrap 并发（advisory lock）、ApiKeyStore 与 UserDB 共表
  互操作、ScheduledTaskStore 的 claim_due 乐观领取 + FK CASCADE、
  ProdSolutionStore 的 BEGIN IMMEDIATE→FOR UPDATE 替换（save/publish/rollback
  版本链）、WorkspaceAssistantSessionStore 与 AgentPlatformService 的 UPSERT
  分派（sqlite insert → postgresql insert）。
- host 侧 27 张表（docs/specs/260710-host-pg-migration/）：sessions/memory 的
  RETURNING 序号预留、bind_skill_once 竞态、create_share 撞车重试；六个业务
  store（agent_board/software_factory v1+v2/vibe_coding/quick_scenarios/
  agent_biz_role）的 upsert 语义与（新生效的）FK CASCADE；payload 停写迁移
  与端口池的 host_id 分区。
"""

from __future__ import annotations

import os
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest

PG_URL = os.environ.get("BLADE_AGENT_TEST_PG_URL", "")

pytestmark = pytest.mark.skipif(
    not PG_URL.startswith(("postgresql", "postgres")),
    reason="设 BLADE_AGENT_TEST_PG_URL 指向 postgres 才跑 PG 可移植性测试",
)


_ALL_TABLES = (
    # server 侧 14 张平台表（PR #1206）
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
    # host 侧 27 张表（本次迁移，docs/specs/260710-host-pg-migration/）
    "sessions",
    "session_shares",
    "session_extra_info",
    "session_extra_task_index",
    "memories",
    "llm_payloads",
    "payload_annotations",
    "quick_scenarios",
    "agent_biz_role",
    "agent_biz_role_solution",
    "vibe_coding_config",
    "vibe_coding_deploy",
    "agent_board_project",
    "agent_board_session",
    "agent_board_agent_config",
    "agent_board_task",
    "agent_board_task_event",
    "software_factory_software",
    "software_factory_shared_file",
    "software_factory_topic",
    "software_factory_topic_module",
    "software_factory_v2_project",
    "software_factory_v2_session",
    "software_factory_v2_agent_config",
    "software_factory_v2_task",
    "sandbox_port_pool",
    "sandbox_port_change_notifications",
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


# ---------------------------------------------------------------------------
# 小工具：绕过 store 的懒种子/懒重建副作用，直接摸表做级联/计数断言
# ---------------------------------------------------------------------------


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


# ---------------------------------------------------------------------------
# host 侧：sessions（SessionIndex）—— 02-sessions索引与memory.md §7
# ---------------------------------------------------------------------------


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
    assert idx.delete("s1") is False  # 二次删除是 no-op，不报错


def test_sessions_bind_skill_once_race_and_release_rollback(tmp_path: Path) -> None:
    from blade_agent.host.sessions.index import SessionIndex

    idx = SessionIndex(tmp_path / "ws2")
    idx.create("s1", "intent-0")

    results: list[bool] = []

    def worker() -> None:
        results.append(idx.bind_skill_once("s1", "skill-x", "intent-bound"))

    threads = [threading.Thread(target=worker) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert sum(results) == 1  # 竞态下只有一次真正生效（原子条件更新）
    bound = idx.get("s1")
    assert bound is not None
    assert bound.bound_skill_id == "skill-x"
    assert bound.intent == "intent-bound"

    # 已绑定后再次 bind_skill_once 必须失败——绑定后不可变语义
    assert idx.bind_skill_once("s1", "skill-y", "intent-y") is False

    # 回滚路径：primary-skill.json 落盘失败时用 release_bound_skill 撤销
    assert idx.release_bound_skill("s1", "skill-x", "intent-0") is True
    released = idx.get("s1")
    assert released is not None
    assert released.bound_skill_id is None
    assert released.intent == "intent-0"

    # release 用不匹配的 expected_skill_id 不应误伤其他并发绑定
    idx.bind_skill_once("s1", "skill-z", "intent-z")
    assert idx.release_bound_skill("s1", "skill-not-matching", "intent-x") is False
    still_bound = idx.get("s1")
    assert still_bound is not None
    assert still_bound.bound_skill_id == "skill-z"


def test_sessions_upsert_extra_info_cross_table_atomic(tmp_path: Path) -> None:
    from blade_agent.host.sessions.index import SessionIndex

    idx = SessionIndex(tmp_path / "ws3")
    idx.create("s1", "intent")

    first = idx.upsert_extra_info("s1", {"tasks": [{"task_id": "t1"}, {"task_id": "t2"}]})
    info = idx.get_extra_info("s1")
    assert info is not None and info.extra == {"tasks": [{"task_id": "t1"}, {"task_id": "t2"}]}
    assert {i.session_id for i in idx.find_extra_info_by_task_id("t1")} == {"s1"}
    assert {i.session_id for i in idx.find_extra_info_by_task_id("t2")} == {"s1"}

    # 覆盖写：task 索引整表替换（旧 task_id 从索引消失），created_at 保持不变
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

    # 第二次分享撞上第一次用过的 token：捕获 IntegrityError、rollback、换新 token 重试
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
    assert len(set(values)) == 1100  # 跨 3 个 512 大小的区块（RETURNING 预留）不重号
    assert idx.current_sequence("s1") == 1100


# ---------------------------------------------------------------------------
# host 侧：memory（MemoryStore）—— 打分/淘汰排序须与 SQLite 单测同序
# 场景复用 tests/test_memory_phase1.py::TestScoringOrder / test_evict_keeps_highest_scoring
# ---------------------------------------------------------------------------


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
    assert score_diff < 0.01  # hit_count 超过 5 之后不再带来额外分数优势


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


# ---------------------------------------------------------------------------
# host 侧：agent_board —— task_event upsert 语义、级联删清空子表
# ---------------------------------------------------------------------------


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
        source_id="src-1",  # 同一 (task_id, session_id, source_id) —— UNIQUE 冲突走 DO UPDATE
        kind="progress",
        description="更新后",
    )
    assert second is not None
    assert second.id == first.id  # 同一行被更新，不是新插入一行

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
    assert _raw_count("agent_board_agent_config", project_id=project.id) > 0  # create() 已种默认 agent

    assert store.delete_for_user(project.id, "u1") is True

    # 子表行随父行删除被数据库级联清空——不是靠 store 手工再删一遍（直接摸表，
    # 绕开 list_agent_configs 的懒种子副作用，它会为已删除的 project 重新插入）。
    assert store.list_sessions(project.id) == []
    assert store.list_tasks(project.id) == []
    assert store.list_all_task_events(project.id) == []
    assert _raw_count("agent_board_session", project_id=project.id) == 0
    assert _raw_count("agent_board_agent_config", project_id=project.id) == 0
    assert _raw_count("agent_board_task", project_id=project.id) == 0
    assert _raw_count("agent_board_task_event", project_id=project.id) == 0


# ---------------------------------------------------------------------------
# host 侧：software_factory v1 —— replace_topics_for_user 终态一致性（高风险方法）
# ---------------------------------------------------------------------------


def test_software_factory_replace_topics_preserves_module_state_across_move(
    tmp_path: Path,
) -> None:
    from blade_agent.host.software_factory.store import SoftwareFactoryStore

    store = SoftwareFactoryStore(tmp_path / "factory.db")
    software = store.create(user_id="u1", name="sw", description="d")

    # 初始 3 个 topic，每个 topic 自动种出 5 个默认模块（MODULE_BLUEPRINTS）。
    store.replace_topics_for_user(
        software.id,
        user_id="u1",
        topics=[("t1", "T1", "D1"), ("t2", "T2", "D2"), ("t3", "T3", "D3")],
    )

    # 给 t1 的 coding 模块绑一个 session：写入 session_id/label/timeline。
    bound = store.bind_topic_module_session(
        software.id,
        user_id="u1",
        topic_key="t1",
        module_key="coding",
        session_id="sess-1",
        label="L1",
    )
    assert bound is not None

    # 一次 replace 调用里同时做：重命名 t1(内容不变、key 变 → 触发"迁移"路径)、
    # 调整顺序(t2 排到最前 = move)、删除 t3、新增 t4。
    result = store.replace_topics_for_user(
        software.id,
        user_id="u1",
        topics=[("t2", "T2", "D2"), ("t1x", "T1", "D1"), ("t4", "T4", "D4")],
    )

    assert [t.topic_key for t in result] == ["t2", "t1x", "t4"]  # 顺序即 move 的结果

    modules = store.list_topic_modules_for_user(software.id, user_id="u1")
    by_topic: dict[str, list[Any]] = {}
    for m in modules:
        by_topic.setdefault(m.topic_key, []).append(m)

    assert "t3" not in by_topic  # 删除的 t3 一个模块都不剩
    assert "t1" not in by_topic  # 旧 key 已被迁走（内容匹配触发 rename/move）

    assert len(by_topic["t4"]) == 5  # 新增的 t4 拿到全新的默认模块
    assert all(m.session_id is None for m in by_topic["t4"])

    assert len(by_topic["t2"]) == 5  # 未参与迁移的 t2 模块原样保留

    t1x_coding = next(m for m in by_topic["t1x"] if m.module_key == "coding")
    assert t1x_coding.session_id == "sess-1"  # 迁移后 session_id 幸存
    assert t1x_coding.label == "L1"  # label 幸存
    assert "in_progress" in t1x_coding.timeline_json  # timeline 幸存
    assert len(by_topic["t1x"]) == 5


# ---------------------------------------------------------------------------
# host 侧：software_factory v2 —— PRAGMA foreign_keys=ON 后首次真正生效的级联删
# ---------------------------------------------------------------------------


def test_software_factory_v2_cascade_delete_project_clears_children(tmp_path: Path) -> None:
    from blade_agent.host.software_factory_v2.store import FactoryV2Store

    store = FactoryV2Store(tmp_path / "factory-v2.db")
    project = store.create("u1", "proj", "desc", "/tmp/x", "blank")
    store.add_session(project.id, "s1", "main", "L1", "sol1", "role1")
    task = store.create_task(
        project.id,
        title="t1",
        status="unassigned",
        assignee_type="agent",
        assignee_name="a1",
    )
    assert task.project_id == project.id
    assert _raw_count("software_factory_v2_agent_config", project_id=project.id) > 0

    assert store.delete_for_user(project.id, "u1") is True

    # 现网连接曾经从未开 foreign_keys=ON，DDL 里的 ON DELETE CASCADE 从未真正生效；
    # 共享 engine 后必须真的级联——这是本次迁移新生效的行为，显式确认（03 §3）。
    assert store.list_sessions(project.id) == []
    assert store.list_tasks(project.id) == []
    assert _raw_count("software_factory_v2_session", project_id=project.id) == 0
    assert _raw_count("software_factory_v2_task", project_id=project.id) == 0
    assert _raw_count("software_factory_v2_agent_config", project_id=project.id) == 0


# ---------------------------------------------------------------------------
# host 侧：vibe_coding —— JOIN sessions 的 list_for_user；部署版本 UNIQUE 冲突语义
# ---------------------------------------------------------------------------


def test_vibe_coding_list_for_user_joins_sessions(tmp_path: Path) -> None:
    from blade_agent.host.sessions.index import SessionIndex
    from blade_agent.host.vibe_coding.store import VibeCodingConfigStore

    idx = SessionIndex(tmp_path / "vibe-ws")
    idx.create("s1", "intent", user_id="u1")
    idx.create("s2", "intent", user_id="u2")

    store = VibeCodingConfigStore(tmp_path / "vibe.db")
    store.create("s1", "cfg1", "template-a", test_port=None)
    store.create("s2", "cfg2", "template-a", test_port=None)

    assert [c.session_id for c in store.list_for_user("u1")] == ["s1"]
    assert [c.session_id for c in store.list_for_user("u2")] == ["s2"]
    assert store.list_for_user("u3") == []


def test_vibe_coding_deploy_version_conflict_raises(tmp_path: Path) -> None:
    from blade_agent.host.vibe_coding.store import VibeCodingConfigStore

    store = VibeCodingConfigStore(tmp_path / "vibe2.db")
    store.create("s1", "cfg1", "template-a", test_port=None)
    store.create_deploy_record("s1", "v1", "/releases/v1", note="first")

    with pytest.raises(RuntimeError, match="already exists"):
        store.create_deploy_record("s1", "v1", "/releases/v1-again", note="dup")

    # 冲突后（IntegrityError 被捕获并 rollback）后续操作不受污染的事务残留影响
    records = store.list_deploy_records("s1")
    assert len(records) == 1
    assert records[0].version == "v1"
    store.create_deploy_record("s1", "v2", "/releases/v2")
    assert len(store.list_deploy_records("s1")) == 2


# ---------------------------------------------------------------------------
# host 侧：quick_scenarios / agent_biz_role —— 核心往返
# ---------------------------------------------------------------------------


def test_quick_scenarios_roundtrip(tmp_path: Path) -> None:
    from blade_agent.host.quick_scenarios.store import QuickScenarioStore

    store = QuickScenarioStore(tmp_path / "qs.db")
    created = store.create(
        user_id="u1",
        name="场景1",
        prompt_template="do {{x}}",
        skills=["skill-a"],
        preview_urls=[{"url": "https://x"}],
        init_script="echo hi",
        icon="🚀",
    )
    assert created.id is not None

    listed = store.list_for_user("u1")
    assert len(listed) == 1
    assert listed[0].name == "场景1"

    updated = store.update(
        created.id,
        user_id="u1",
        name="场景1-改",
        prompt_template="do {{y}}",
        skills=["skill-b"],
        preview_urls=[],
        init_script="",
        icon="✨",
    )
    assert updated is not None
    assert updated.name == "场景1-改"
    assert updated.skills == ["skill-b"]

    assert store.delete(created.id, user_id="u1") is True
    assert store.list_for_user("u1") == []
    assert store.delete(created.id, user_id="u1") is False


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


# ---------------------------------------------------------------------------
# host 侧：payload —— 标注 CRUD + purge 级联删；写入门禁仍关闭
# ---------------------------------------------------------------------------


def test_payload_annotation_crud_and_purge_cascade(tmp_path: Path) -> None:
    from blade_agent.host.sessions.payload_log_store import PayloadLogStore, PayloadRecord

    store = PayloadLogStore(tmp_path / "payload.db")
    record = PayloadRecord(
        id="pl-1",
        session_id="s1",
        chat_run_id="run-1",
        model="gpt-x",
        request_body={"messages": []},
        started_at=datetime.now(timezone.utc).isoformat(),
    )
    # 写入路径现关闭（should_log=False，见下一条测试）；这里直接调内部方法构造
    # 数据来测试仍在用的标注 CRUD + purge，做法同 04-payload日志与端口池.md §1.2。
    store._insert(record)

    payloads = store.list_payloads("s1")
    assert len(payloads) == 1
    assert payloads[0]["id"] == "pl-1"

    annotation = store.create_annotation("pl-1", anchor_text="hello", comment="需要澄清")
    assert annotation is not None
    assert store.list_annotations("pl-1")[0].comment == "需要澄清"

    updated = store.update_annotation("pl-1", annotation.id, "已澄清")
    assert updated is not None
    assert updated.comment == "已澄清"

    # 对不存在的 payload 创建标注返回 None（业务层校验：payload 必须先存在）
    assert store.create_annotation("does-not-exist", anchor_text="x", comment="y") is None

    assert store.delete_annotation("pl-1", annotation.id) is True
    assert store.list_annotations("pl-1") == []

    # 重新造一条标注，验证 purge（cleanup_loop 用的路径）连带级联删除
    annotation2 = store.create_annotation("pl-1", anchor_text="hello2", comment="c2")
    assert annotation2 is not None
    store._purge_session_sync("s1")  # purge_session 是它的 asyncio.to_thread 包装
    assert store.list_payloads("s1") == []
    assert store.list_annotations("pl-1") == []  # 靠 FK ON DELETE CASCADE，不是手工删


def test_payload_should_log_write_path_still_disabled() -> None:
    """#1132 hotfix 的写入停用门禁必须保留，防止本次迁移顺手打开写入（04 §1.1）。"""
    import inspect

    from blade_agent.host.llm.payload_log import PayloadLoggingLLMClient

    source = inspect.getsource(PayloadLoggingLLMClient.complete)
    assert "should_log = False" in source


# ---------------------------------------------------------------------------
# host 侧：sandbox_port_pool —— host_id 分区、耗尽回收、通知消费
# ---------------------------------------------------------------------------


def test_port_pool_same_host_allocate_release_reuse(tmp_path: Path) -> None:
    from blade_agent.services.sandbox_port_pool import SandboxPortPool

    pool = SandboxPortPool(tmp_path / "pool.db", host_port_start=21000, host_port_end=21004)
    bound = pool.allocate("s1", count=2)
    assert len(bound) == 2

    # 幂等：已分配的会话再次 allocate 同样的 count 返回同一批端口
    again = pool.allocate("s1", count=2)
    assert again == bound

    released = pool.release("s1")
    assert released == 2
    assert pool.list_by_session("s1") == []

    reused = pool.allocate("s2", count=2)
    assert {b.host_port for b in reused} == {b.host_port for b in bound}


def test_port_pool_cross_host_isolation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from blade_agent.services.sandbox_port_pool import SandboxPortPool

    monkeypatch.setenv("BLADE_AGENT_HOST_ID", "host-a")
    pool_a = SandboxPortPool(tmp_path / "pool-a.db", host_port_start=21000, host_port_end=21004)
    monkeypatch.setenv("BLADE_AGENT_HOST_ID", "host-b")
    pool_b = SandboxPortPool(tmp_path / "pool-b.db", host_port_start=21000, host_port_end=21004)

    pool_a.allocate("sess-a", count=2)
    pool_b.allocate("sess-b", count=2)

    assert pool_a.allocated_session_ids() == {"sess-a"}
    assert pool_b.allocated_session_ids() == {"sess-b"}
    assert pool_a.list_by_session("sess-b") == []  # 两台机器互不可见
    assert pool_b.list_by_session("sess-a") == []


def test_port_pool_consume_port_change_notification(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """通知消费——chat_hooks.py::PortChangeNotificationHook 复用的
    consume_port_change_notification：读到一次就删，不可重复消费。直接写入
    通知行来验证读/删语义，绕开下面测试记录的 reclaim 路径 bug。"""
    import json
    import time

    import sqlalchemy as sa

    from blade_agent.host.db_models import SandboxPortChangeNotification
    from blade_agent.services.sandbox_port_pool import SandboxPortPool

    monkeypatch.setenv("BLADE_AGENT_HOST_ID", "host-notify")
    pool = SandboxPortPool(tmp_path / "pool.db", host_port_start=21000, host_port_end=21002)
    with pool._sessionmaker() as s:
        s.execute(
            sa.insert(SandboxPortChangeNotification).values(
                host_id=pool._host_id,
                session_id="s1",
                old_ports=json.dumps([21000, 21001]),
                created_at=time.time(),
            )
        )
        s.commit()

    consumed = pool.consume_port_change_notification("s1")
    assert consumed == [21000, 21001]
    assert pool.consume_port_change_notification("s1") is None  # 消费后不可重复读


def test_port_pool_reclaim_on_exhaustion_works_on_postgresql(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """回归：``SandboxPortPool._reclaim_within_txn`` 原先执行
    ``SELECT DISTINCT session_id ... ORDER BY sessions.last_sequence ASC``，
    在 PostgreSQL 上不合法（DISTINCT 查询的 ORDER BY 列必须出现在 SELECT
    列表里，SQLite 对此宽松放行但 PG 会报
    ``psycopg.errors.InvalidColumnReference``），且原来的
    ``except sa_exc.DBAPIError: return []`` 吞错但不 rollback，导致
    ``reclaim_ports()`` 静默返回 ``[]``、``allocate()`` 内部自动重试炸出裸
    ``DBAPIError``（04-payload日志与端口池.md §2.3 要求的"耗尽→回收→重试"
    路径在 PG 上完全不可用）。修复：把 ``last_sequence`` 一并纳入 DISTINCT
    的列集合（同一 session 经 JOIN 只对应唯一一个 last_sequence，不改变去重
    结果），移除吞错分支。这里验证修复后的正确行为。
    """
    from blade_agent.host.sessions.index import SessionIndex
    from blade_agent.services.sandbox_port_pool import SandboxPortPool

    monkeypatch.setenv("BLADE_AGENT_HOST_ID", "host-reclaim-fixed")
    idx = SessionIndex(tmp_path / "ws")
    idx.create("s-old", "intent-old")  # 未置顶——按语义本应可被回收
    idx.create("s-old2", "intent-old2")

    pool = SandboxPortPool(tmp_path / "ws" / ".sessions.db", host_port_start=21000, host_port_end=21002)
    pool.allocate("s-old", count=3)  # 占满 3 个端口的池子

    # 1) 独立调用 reclaim_ports()：应真正回收 s-old 的 3 个端口。
    reclaimed = pool.reclaim_ports(3)
    assert len(reclaimed) == 1 and reclaimed[0].session_id == "s-old"
    assert pool.list_by_session("s-old") == []  # 端口已释放

    # 2) 重新占满后，allocate() 内部触发的自动回收+重试应顺利拿到新端口，
    #    而不是抛出裸 DBAPIError。
    pool.allocate("s-old2", count=3)
    bindings = pool.allocate("s-new", count=3)
    assert len(bindings) == 3


# ---------------------------------------------------------------------------
# infra —— Alembic 二次 autogenerate 空 diff；41 张表齐全
# ---------------------------------------------------------------------------


def test_all_41_tables_present_in_pg() -> None:
    import sqlalchemy as sa

    from blade_agent.server import db as db_module

    db_module.get_sessionmaker(Path("/tmp/unused-41-tables.db"))
    engine = db_module.get_engine(Path("/tmp/unused-41-tables.db"))
    with engine.connect() as conn:
        tables = {
            row[0]
            for row in conn.execute(
                sa.text("select tablename from pg_tables where schemaname='public'")
            )
        }
    assert len(_ALL_TABLES) == 41
    assert set(_ALL_TABLES) <= tables


def test_alembic_autogenerate_is_empty_after_upgrade() -> None:
    """Alembic upgrade head 之后再跑一次 autogenerate 应为空 diff——防止 ORM 模型
    与迁移脚本漂移（01-基础设施与模型.md §3 的验收项）。"""
    from alembic.autogenerate import compare_metadata
    from alembic.migration import MigrationContext

    from blade_agent.host.db_models import Base
    from blade_agent.server import db as db_module

    db_module.get_sessionmaker(Path("/tmp/unused-autogen.db"))
    engine = db_module.get_engine(Path("/tmp/unused-autogen.db"))
    with engine.connect() as conn:
        migration_ctx = MigrationContext.configure(conn)
        diff = compare_metadata(migration_ctx, Base.metadata)
    assert diff == [], f"non-empty autogenerate diff after upgrade head: {diff}"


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

    # 警告只在【每个 URL 首次】建 engine 时打一次；autouse fixture 自己已经为这个
    # URL 建过一次 engine（用于 TRUNCATE 清库），这里 dispose 掉重置状态，让该 URL
    # 重新走一次"首次建 engine"分支。
    db_module.dispose_all()
    with caplog.at_level(logging.WARNING, logger="blade_agent.host.db"):
        db_module.get_sessionmaker(sessions_db)

    assert any(
        str(sessions_db) in record.getMessage() and "PostgreSQL" in record.getMessage()
        for record in caplog.records
    )
