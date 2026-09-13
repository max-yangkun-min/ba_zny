"""host+server 全部 store 共用的 DB 基建（engine 注册表 + Alembic runner）。

默认 SQLite(零改动);配 env ``BLADE_AGENT_DATABASE_URL``(非 sqlite)后切 PostgreSQL,
schema 由 Alembic(``server/alembic/``)管理。engine 按【解析后的 URL】缓存——不是全局
单例——因为测试不经过 ``init_deps``，会直接用不同的 tmp_path 构造各个 store（见
tests/conftest.py、tests/test_scheduled_task_store.py 等），每个 tmp_path 必须解析出
独立的 sqlite engine；而生产全部 store 传的是同一个 ``workspace/.sessions.db``，天然
解析到同一个 URL、命中缓存、共享一套 PG 连接池。

host+server 全部 store 共用同一个 metadata（``blade_agent.host.db_models.Base``），共享
同一条 Alembic 版本链、同一个 PG 库。PG 模式下 ``workspace/.sessions.db`` 不再被创建——
两库并存只是 PR #1206 的过渡态，本次（docs/specs/260710-host-pg-migration/）迁完即废除。

本模块下沉在 host 是因为依赖方向 server -> host（host 不得 import server）；
``server/src/blade_agent/server/db.py`` 是薄 re-export，保持公开名字不变。
"""

from __future__ import annotations

import logging
import os
import socket
import threading
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from sqlalchemy import create_engine, event
from sqlalchemy.dialects.postgresql import insert as _pg_insert
from sqlalchemy.dialects.sqlite import insert as _sqlite_insert
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import NullPool

from . import db_models

logger = logging.getLogger(__name__)

_ENGINES: dict[str, Engine] = {}
_SESSIONMAKERS: dict[str, sessionmaker[Session]] = {}
_SQLITE_SCHEMA_READY: set[str] = set()  # 已跑过 create_all 的 sqlite URL
_PG_MIGRATED: set[str] = set()  # 已跑过 alembic 的非 sqlite URL
_LOCK = threading.Lock()

# advisory lock key 登记表 —— ba 专用，避开 bh(728312)/其它服务占用的常量。
_PG_ALEMBIC_LOCK_KEY = 728313
# 02(auth.py)的 ensure_admin_from_env_or_bootstrap 用它做跨进程 bootstrap 竞态保护。
PG_ADMIN_BOOTSTRAP_LOCK_KEY = 728314
# sandbox_port_pool 分配段用它做跨进程串行化（04-payload日志与端口池.md §2）。
PG_PORT_POOL_LOCK_KEY = 728315
PG_VIBE_PORT_LOCK_KEY = 728316
# PublishService 的 AI 评价总结重算:"校验认领是否仍然有效 → PATCH 回写
# blade-os → 落库 complete" 这段关键区间跨进程/跨实例互斥用(第二个参数
# 传 project_id,同一个 key 配不同 project_id 天然实现按 project 分段)。
# 会话级锁(不是 xact 版本)——这段区间横跨一次到 blade-os 的网络请求,
# 不能包进数据库事务里；cluster_mode 下同一个 project 的不同协作者可能
# 被 gateway 按 user_id 路由到不同 ba 实例,进程内锁管不到这种情况。见
# host/src/blade_agent/host/agent_board/_project_market_version_store.py
# 的 market_version_lock。
PG_MARKET_REVIEW_SUMMARY_LOCK_KEY = 728317


def get_host_id() -> str:
    """本机标识——sandbox_port_pool 等按 host_id 分区的表用它区分宿主机。
    多实例部署时每台宿主机必须配唯一且稳定的 ``BLADE_AGENT_HOST_ID``；单机部署
    留空即用 hostname，行为等价于迁移前。放在 host 侧（而非 server/services/
    sandbox_port_pool.py）是因为 host/sessions/manager.py 的 read_sandbox_ports
    也要用它按 host_id 过滤，host 不能 import server（依赖方向 server -> host）。
    """
    return (os.environ.get("BLADE_AGENT_HOST_ID") or "").strip() or socket.gethostname()


def resolve_database_url(db_path: str | Path) -> str:
    """env 配了【非 sqlite】的 ``BLADE_AGENT_DATABASE_URL`` 才改道；否则(未配 /
    配的是 sqlite:// 开头)一律回落到调用方传入的 ``db_path``——与 bh 的
    ``external_db()`` 判据一致：按方言而非"URL 是否非空"判定，避免
    ``BLADE_AGENT_DATABASE_URL=sqlite:///...`` 这种取值误把 PG 专属逻辑打开。
    """
    raw = (os.environ.get("BLADE_AGENT_DATABASE_URL") or "").strip()
    if raw and not raw.startswith("sqlite"):
        if raw.startswith("postgresql+psycopg://"):
            return raw
        if raw.startswith("postgres://") or raw.startswith("postgresql://"):
            return raw.replace("postgres://", "postgresql://", 1).replace(
                "postgresql://", "postgresql+psycopg://", 1
            )
        return raw  # dm+dmPython:// 等其它带 driver 的 URL 原样透传
    return f"sqlite:///{db_path}"


def _sqlite_pragmas_listener(dbapi_connection, _connection_record) -> None:  # noqa: ANN001
    # 必须按驱动模块判定，不能 try/except 兜非 sqlite——PG 上执行 PRAGMA 会失败并
    # 污染整个 psycopg 事务，后续所有语句报 InFailedSqlTransaction（bos 踩过）。
    if "sqlite" not in type(dbapi_connection).__module__:
        return
    cur = dbapi_connection.cursor()
    try:
        cur.execute("PRAGMA journal_mode=WAL")
        cur.execute("PRAGMA busy_timeout=5000")
        cur.execute("PRAGMA synchronous=NORMAL")
        # host 侧多张表的 FK（agent_board/
        # payload_annotations 等）依赖它；SQLite 默认关闭外键约束。存量库首次开启
        # 后可能暴露孤儿行，由各 store 的 legacy 补列逻辑一次性清理（见 01 §6）。
        cur.execute("PRAGMA foreign_keys=ON")
        # SQLite's built-in LIKE/LOWER only folds ASCII. The session console
        # needs Python-compatible Unicode-insensitive title matching.
        dbapi_connection.create_function(
            "unicode_lower",
            1,
            lambda value: None if value is None else str(value).lower(),
            deterministic=True,
        )
    finally:
        cur.close()


def _make_engine(url: str) -> Engine:
    connect_args: dict[str, object] = {}
    engine_kwargs: dict[str, object] = {}
    if url.startswith("sqlite"):
        connect_args["check_same_thread"] = False
    else:
        # 盒子上 PG 连接=进程，摁住连接数：与 bh/bos 同款预算。
        engine_kwargs["pool_size"] = 5
        engine_kwargs["max_overflow"] = 5
        engine_kwargs["pool_pre_ping"] = True

    engine = create_engine(url, future=True, connect_args=connect_args, **engine_kwargs)
    if url.startswith("sqlite"):
        event.listens_for(engine, "connect")(_sqlite_pragmas_listener)
    return engine


def _ensure_sqlite_schema(engine: Engine, url: str) -> None:
    if url in _SQLITE_SCHEMA_READY:
        return
    db_models.Base.metadata.create_all(engine, checkfirst=True)
    # session_runtime predates native daemon agents. SQLite's create_all does
    # not alter an existing table, so add the nullable column in place.
    with engine.begin() as conn:
        columns = {
            str(row[1])
            for row in conn.exec_driver_sql("PRAGMA table_info(session_runtime)").fetchall()
        }
        for column in ("agent_runtime_id", "provider_thread_id"):
            if column not in columns:
                conn.exec_driver_sql(
                    f"ALTER TABLE session_runtime ADD COLUMN {column} TEXT"
                )
        for column, declaration in (
            ("runtime_generation", "INTEGER NOT NULL DEFAULT 1"),
            ("runtime_state", "TEXT NOT NULL DEFAULT 'active'"),
        ):
            if column not in columns:
                conn.exec_driver_sql(f"ALTER TABLE session_runtime ADD COLUMN {column} {declaration}")
    # agent_board_project_market_version 同理：listing_id/pending_* 这几列是
    # 后加的，老部署的库里这张表已经存在（只有 project_id/last_known_version/
    # updated_at），create_all 不会给已存在的表补列，实测在一台老库上直接
    # 复现过：INSERT 时报 "table agent_board_project_market_version has no
    # column named listing_id"，市场版本轮询、AI 评价总结重算全部 500。
    with engine.begin() as conn:
        market_version_columns = {
            str(row[1])
            for row in conn.exec_driver_sql(
                "PRAGMA table_info(agent_board_project_market_version)"
            ).fetchall()
        }
        for column, declaration in (
            ("listing_id", "TEXT"),
            ("pending_version", "INTEGER"),
            ("pending_token", "TEXT"),
            ("pending_started_at", "TEXT"),
        ):
            if market_version_columns and column not in market_version_columns:
                conn.exec_driver_sql(
                    f"ALTER TABLE agent_board_project_market_version "
                    f"ADD COLUMN {column} {declaration}"
                )
    # Session runtime versions are also added after the original sessions table
    # was created. SQLite's create_all does not alter an existing table, so
    # explicitly add the nullable columns for existing deployments.
    with engine.begin() as conn:
        session_columns = {
            str(row[1])
            for row in conn.exec_driver_sql("PRAGMA table_info(sessions)").fetchall()
        }
        for column in ("ba_version", "sandbox_version"):
            if column not in session_columns:
                conn.exec_driver_sql(f"ALTER TABLE sessions ADD COLUMN {column} TEXT")

        # ``create_all`` does not reliably add indexes when only the table already
        # exists, while CREATE INDEX IF NOT EXISTS is cheap and idempotent.
        if {"user_id", "updated_at"}.issubset(session_columns):
            conn.exec_driver_sql(
                "CREATE INDEX IF NOT EXISTS idx_sessions_user_updated "
                "ON sessions (user_id, updated_at)"
            )
        if {"status", "updated_at"}.issubset(session_columns):
            conn.exec_driver_sql(
                "CREATE INDEX IF NOT EXISTS idx_sessions_status_updated "
                "ON sessions (status, updated_at)"
            )
    # The operations analytics time range was added after ops_batch shipped.
    # Alembic upgrades external databases, but existing SQLite deployments use
    # create_all above, which does not add columns to an existing table.
    with engine.begin() as conn:
        ops_batch_columns = {
            str(row[1])
            for row in conn.exec_driver_sql("PRAGMA table_info(ops_batch)").fetchall()
        }
        for column in ("analysis_start", "analysis_end"):
            if column not in ops_batch_columns:
                conn.exec_driver_sql(f"ALTER TABLE ops_batch ADD COLUMN {column} TEXT")
    # 群消息的附件引用列是在 chat_room_message 建出来之后才加的。同理：SQLite 的
    # create_all 不会给已存在的表补列，老库上发一条消息就直接
    # "table chat_room_message has no column named attachments_json"，整个群聊
    # 发不出话。
    with engine.begin() as conn:
        room_message_columns = {
            str(row[1])
            for row in conn.exec_driver_sql(
                "PRAGMA table_info(chat_room_message)"
            ).fetchall()
        }
        if room_message_columns and "attachments_json" not in room_message_columns:
            conn.exec_driver_sql(
                "ALTER TABLE chat_room_message "
                "ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'"
            )
    # chat_room_member.icon 同样是后加的列。老库上加智能体会报
    # "table chat_room_member has no column named icon"。
    with engine.begin() as conn:
        member_columns = {
            str(row[1])
            for row in conn.exec_driver_sql(
                "PRAGMA table_info(chat_room_member)"
            ).fetchall()
        }
        for column in ("icon", "source_name"):
            if member_columns and column not in member_columns:
                conn.exec_driver_sql(
                    f"ALTER TABLE chat_room_member ADD COLUMN {column} "
                    "TEXT NOT NULL DEFAULT ''"
                )
    # chat_room 的共享大屏三列也是后加的，老库上任何一次上屏都会报 no such column。
    with engine.begin() as conn:
        room_columns = {
            str(row[1])
            for row in conn.exec_driver_sql("PRAGMA table_info(chat_room)").fetchall()
        }
        for column in ("stage_file", "stage_holder_member_id", "stage_since"):
            if room_columns and column not in room_columns:
                conn.exec_driver_sql(
                    f"ALTER TABLE chat_room ADD COLUMN {column} TEXT NOT NULL DEFAULT ''"
                )
        if room_columns and "agent_turn_limit" not in room_columns:
            conn.exec_driver_sql(
                "ALTER TABLE chat_room ADD COLUMN agent_turn_limit "
                "INTEGER NOT NULL DEFAULT 20"
            )
    # 活跃成员的两条唯一不变量也要给老库补上。 ``create_all`` 在表已存在时不会
    # 新建索引，而这两条是多 worker 下真正的兵底——缺了它们，两个 worker 同时邀请
    # 同一个人的竞态又敢回来了。老库里已经有重复时先清掉，不然建索引会直接失败。
    with engine.begin() as conn:
        member_indexes = {
            str(row[1])
            for row in conn.exec_driver_sql(
                "PRAGMA index_list(chat_room_member)"
            ).fetchall()
        }
        if member_indexes:
            conn.exec_driver_sql(
                "DELETE FROM chat_room_member WHERE kind = 'user' "
                "AND removed_at IS NULL AND id NOT IN ("
                "  SELECT keep.id FROM ("
                "    SELECT id, ROW_NUMBER() OVER ("
                "      PARTITION BY room_id, user_id ORDER BY joined_at, id"
                "    ) AS rn FROM chat_room_member"
                "    WHERE kind = 'user' AND removed_at IS NULL"
                "  ) AS keep WHERE keep.rn = 1"
                ")"
            )
            conn.exec_driver_sql(
                "DELETE FROM chat_room_member WHERE removed_at IS NULL "
                "AND id NOT IN ("
                "  SELECT keep.id FROM ("
                "    SELECT id, ROW_NUMBER() OVER ("
                "      PARTITION BY room_id, display_name ORDER BY joined_at, id"
                "    ) AS rn FROM chat_room_member"
                "    WHERE removed_at IS NULL"
                "  ) AS keep WHERE keep.rn = 1"
                ")"
            )
            if "uq_chat_room_member_active_user" not in member_indexes:
                conn.exec_driver_sql(
                    "CREATE UNIQUE INDEX IF NOT EXISTS "
                    "uq_chat_room_member_active_user "
                    "ON chat_room_member (room_id, user_id) "
                    "WHERE removed_at IS NULL AND kind = 'user'"
                )
            if "uq_chat_room_member_active_name" not in member_indexes:
                conn.exec_driver_sql(
                    "CREATE UNIQUE INDEX IF NOT EXISTS "
                    "uq_chat_room_member_active_name "
                    "ON chat_room_member (room_id, display_name) "
                    "WHERE removed_at IS NULL"
                )
    _cleanup_sqlite_fk_orphans(engine)
    _SQLITE_SCHEMA_READY.add(url)


# (child_table, fk_column, parent_table, parent_pk_column, action)。按依赖顺序排列——
# project/software 级联子表先清，再清依赖那些子表自身 PK 的孙表（task_event 依赖
# task，topic_module 依赖 topic）。"delete" 对应 DDL 的 ON DELETE CASCADE 语义，
# "set_null" 对应 ON DELETE SET NULL（agent_config_id 等可空外键）。
_SQLITE_FK_ORPHAN_CLEANUPS: tuple[tuple[str, str, str, str, str], ...] = (
    (
        "agent_board_project_runtime",
        "project_id",
        "agent_board_project",
        "id",
        "delete",
    ),
    ("agent_board_session", "project_id", "agent_board_project", "id", "delete"),
    ("agent_board_agent_config", "project_id", "agent_board_project", "id", "delete"),
    ("agent_board_task", "project_id", "agent_board_project", "id", "delete"),
    (
        "agent_board_task",
        "agent_config_id",
        "agent_board_agent_config",
        "id",
        "set_null",
    ),
    ("agent_board_task_event", "project_id", "agent_board_project", "id", "delete"),
    ("agent_board_task_event", "task_id", "agent_board_task", "id", "delete"),
    ("payload_annotations", "payload_id", "llm_payloads", "id", "delete"),
)


def _cleanup_sqlite_fk_orphans(engine: Engine) -> None:
    """共享 engine 首次对 sqlite 连接打开 ``PRAGMA foreign_keys=ON`` 后，
    AgentBoard 等历来未开过 FK 的存量库
    可能带孤儿子行——不清理的话老盒子升级后首次 DELETE/INSERT 就会撞 FK 报错。
    一次性、幂等（0 行孤儿时纯 SELECT），见 docs/specs/260710-host-pg-migration/
    01-基础设施与模型.md §6。"""
    with engine.begin() as conn:
        for child, fk_col, parent, parent_pk, action in _SQLITE_FK_ORPHAN_CLEANUPS:
            if action == "delete":
                result = conn.exec_driver_sql(
                    f"DELETE FROM {child} WHERE {fk_col} IS NOT NULL "
                    f"AND {fk_col} NOT IN (SELECT {parent_pk} FROM {parent})"
                )
            else:
                result = conn.exec_driver_sql(
                    f"UPDATE {child} SET {fk_col} = NULL WHERE {fk_col} IS NOT NULL "
                    f"AND {fk_col} NOT IN (SELECT {parent_pk} FROM {parent})"
                )
            if result.rowcount:
                logger.info(
                    "sqlite FK 孤儿清理: %s.%s -> %s.%s 处理 %d 行 (%s)",
                    child,
                    fk_col,
                    parent,
                    parent_pk,
                    result.rowcount,
                    action,
                )


def _alembic_dir() -> Path:
    # host/src/blade_agent/host/db.py -> parents[3] = host/ -> 兄弟目录 server/
    server_dir = Path(__file__).resolve().parents[3].parent / "server"
    assert (server_dir / "alembic.ini").exists(), (
        f"expected server/alembic.ini at {server_dir}, layout drifted?"
    )
    return server_dir


def _run_alembic_upgrade(url: str) -> None:
    """PG/达梦下 schema 唯一真源是 Alembic。多进程首启空库会并发 CREATE TABLE
    撞车——用 pg_advisory_lock 串行化。"""
    from alembic import command
    from alembic.config import Config

    server_dir = _alembic_dir()
    cfg = Config(str(server_dir / "alembic.ini"))
    cfg.set_main_option("script_location", str(server_dir / "alembic"))
    cfg.set_main_option("sqlalchemy.url", url)

    if not url.startswith("postgresql"):
        command.upgrade(cfg, "head")
        return

    lock_engine = create_engine(url, poolclass=NullPool)
    try:
        with lock_engine.connect() as conn:
            conn.execute(
                sa.text("SELECT pg_advisory_lock(:k)"), {"k": _PG_ALEMBIC_LOCK_KEY}
            )
            conn.commit()
            try:
                command.upgrade(cfg, "head")
            finally:
                conn.execute(
                    sa.text("SELECT pg_advisory_unlock(:k)"),
                    {"k": _PG_ALEMBIC_LOCK_KEY},
                )
                conn.commit()
    finally:
        lock_engine.dispose()


def _get_or_init(db_path: str | Path) -> tuple[Engine, sessionmaker[Session], str]:
    url = resolve_database_url(db_path)
    with _LOCK:
        if url not in _ENGINES:
            engine = _make_engine(url)
            _ENGINES[url] = engine
            if url.startswith("sqlite"):
                _ensure_sqlite_schema(engine, url)
            elif url not in _PG_MIGRATED:
                if Path(db_path).exists():
                    # 配了 PG 但老的 .sessions.db 还在——host 数据不会自动搬迁，
                    # PG 是全新库起步，旧文件里的会话/记忆/看板等数据会变得
                    # "看不见"（不是丢，只是这次进程不再读它）。只在每个 URL
                    # 首次建 engine 时提醒一次，避免每个 store 构造都刷屏。
                    logger.warning(
                        "检测到 %s 已存在，但当前配置了 PostgreSQL(BLADE_AGENT_DATABASE_URL)——"
                        "该文件不会被自动迁移，PG 是全新库起步，旧数据需要另行手动迁移。",
                        db_path,
                    )
                _run_alembic_upgrade(url)
                _PG_MIGRATED.add(url)
            _SESSIONMAKERS[url] = sessionmaker(
                bind=engine, autoflush=False, expire_on_commit=False, future=True
            )
        return _ENGINES[url], _SESSIONMAKERS[url], url


def get_sessionmaker(db_path: str | Path) -> sessionmaker[Session]:
    """store ``__init__`` 的唯一入口。同 URL 复用 engine/sessionmaker。"""
    _, sm, _ = _get_or_init(db_path)
    return sm


def get_engine(db_path: str | Path) -> Engine:
    """给需要裸连接做 DDL(老 sqlite 库补列)的 store 用；PG 模式下不应调用
    (schema 完全由 Alembic 管)。"""
    engine, _, _ = _get_or_init(db_path)
    return engine


def is_sqlite(db_path: str | Path) -> bool:
    return resolve_database_url(db_path).startswith("sqlite")


def dispose_all() -> None:
    """app shutdown / 测试清理用：释放全部连接池并清缓存。"""
    with _LOCK:
        for eng in _ENGINES.values():
            eng.dispose()
        _ENGINES.clear()
        _SESSIONMAKERS.clear()
        _SQLITE_SCHEMA_READY.clear()
        _PG_MIGRATED.clear()


def dialect_insert(session: Session):
    """按会话方言选 insert 入口。PG 与 SQLite 的
    ``on_conflict_do_update(index_elements=, set_=)`` 接口一致，只需挑对
    insert 构造器；``.excluded`` 两者同名。"""
    return (
        _pg_insert
        if session.get_bind().dialect.name == "postgresql"
        else _sqlite_insert
    )


def is_postgresql(session: Session) -> bool:
    return session.get_bind().dialect.name == "postgresql"


def lock_session_transaction(session: Session, session_id: str) -> None:
    """Serialize writes and deletion for one session across PostgreSQL processes."""
    if not is_postgresql(session):
        return
    session.execute(
        sa.text("SELECT pg_advisory_xact_lock(hashtextextended(:session_id, 0))"),
        {"session_id": session_id},
    )


def rowcount(result: sa.engine.Result) -> int:
    """``Session.execute()`` 的静态返回类型是泛化的 ``Result[Any]``，pyright 因此
    看不到 ``.rowcount``；DML(update/delete)语句在运行时总是 ``CursorResult``
    而带此属性。集中在这一处做类型收窄，调用点不必各自 ``# type: ignore``。"""
    return result.rowcount  # type: ignore[attr-defined]


def inserted_pk(result: sa.engine.Result) -> Any:
    """同 ``rowcount``：``insert()`` 语句执行结果在运行时是 ``CursorResult``，
    带 ``inserted_primary_key``，但静态类型看不到。"""
    return result.inserted_primary_key  # type: ignore[attr-defined]
