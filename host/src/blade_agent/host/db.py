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
import sqlite3
import threading
from contextlib import closing
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from sqlalchemy import create_engine, event
from sqlalchemy.dialects.postgresql import insert as _pg_insert
from sqlalchemy.dialects.sqlite import insert as _sqlite_insert
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import NullPool, StaticPool

from . import db_models

logger = logging.getLogger(__name__)

_ENGINES: dict[str, Engine] = {}
_SESSIONMAKERS: dict[str, sessionmaker[Session]] = {}
_PG_MIGRATED: set[str] = set()
_LOCK = threading.Lock()

_PG_ALEMBIC_LOCK_KEY = 728313
_PG_ALEMBIC_LOCK_TIMEOUT = "10s"
PG_ADMIN_BOOTSTRAP_LOCK_KEY = 728314
PG_PORT_POOL_LOCK_KEY = 728315
PG_VIBE_PORT_LOCK_KEY = 728316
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
        return raw
    return f"sqlite:///{db_path}"


def _sqlite_pragmas_listener(dbapi_connection, _connection_record) -> None:  # noqa: ANN001
    # 必须按驱动模块判定，不能 try/except 兜非 sqlite——PG 上执行 PRAGMA 会失败并
    # 污染整个 psycopg 事务，后续所有语句报 InFailedSqlTransaction（bos 踩过）。
    if "sqlite" not in type(dbapi_connection).__module__:
        return
    cur = dbapi_connection.cursor()
    try:
        cur.execute("PRAGMA busy_timeout=5000")
        cur.execute("PRAGMA journal_mode=WAL")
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
        try:
            workers = max(1, int(os.environ.get("BLADE_AGENT_PYTHON_WORKERS", "1")))
        except ValueError:
            workers = 1
        # The launcher supports up to 16 workers. Keep their shared business
        # pools within 20 connections, with up to 10 for a single worker.
        capacity = max(1, min(10, 20 // workers))
        overflow = min(4, capacity // 2)
        engine_kwargs["pool_size"] = capacity - overflow
        engine_kwargs["max_overflow"] = overflow
        engine_kwargs["pool_timeout"] = 5
        engine_kwargs["pool_pre_ping"] = True

    engine = create_engine(url, future=True, connect_args=connect_args, **engine_kwargs)
    if url.startswith("sqlite"):
        event.listens_for(engine, "connect")(_sqlite_pragmas_listener)
    return engine


def _alembic_dir() -> Path:
    server_dir = Path(__file__).resolve().parents[3].parent / "server"
    assert (server_dir / "alembic.ini").exists(), (
        f"expected server/alembic.ini at {server_dir}, layout drifted?"
    )
    return server_dir


def _alembic_config(url: str):
    from alembic.config import Config

    server_dir = _alembic_dir()
    cfg = Config(str(server_dir / "alembic.ini"))
    cfg.set_main_option("script_location", str(server_dir / "alembic"))
    cfg.set_main_option("sqlalchemy.url", url.replace("%", "%%"))
    cfg.attributes["configure_logger"] = False
    return cfg


def sqlite_target_revision() -> str:
    from alembic.script import ScriptDirectory

    head = ScriptDirectory.from_config(_alembic_config("sqlite://")).get_current_head()
    assert head is not None
    return head


def prepare_sqlite_schema(db_path: Path, *, reuse_primary_marker: bool = False) -> None:
    """Prepare shared SQLite schema before any store uses it."""
    from alembic import command
    from alembic.autogenerate import compare_metadata
    from alembic.migration import MigrationContext
    from ._legacy_sqlite import legacy_sqlite_bootstrap
    from .worker_roles import prepare_once
    from .sessions.mcp_sources import private_file_lock

    db_path = db_path.resolve()
    target = sqlite_target_revision()
    url = f"sqlite:///{db_path}"

    def migrate() -> Path:
        with private_file_lock(db_path.parent, f"{db_path.name}.alembic.lock"):
            engine = create_engine(url, poolclass=NullPool)
            try:
                with engine.connect() as conn:
                    conn.exec_driver_sql("PRAGMA busy_timeout=5000")
                    conn.exec_driver_sql("PRAGMA journal_mode=WAL")
                    conn.exec_driver_sql("PRAGMA foreign_keys=OFF")
                    conn.commit()
                    try:
                        conn.exec_driver_sql("BEGIN IMMEDIATE")
                        cfg = _alembic_config(url)
                        cfg.attributes["connection"] = conn

                        def bootstrap(connection):
                            tables = set(sa.inspect(connection).get_table_names())
                            if "alembic_version" in tables:
                                return
                            legacy = bool(
                                tables.intersection(set(db_models.Base.metadata.tables) | {"chat_projects"})
                            )
                            if legacy:
                                legacy_sqlite_bootstrap(connection, get_host_id())
                            else:
                                db_models.Base.metadata.create_all(connection)
                            from alembic.script import ScriptDirectory

                            MigrationContext.configure(connection).stamp(
                                ScriptDirectory.from_config(cfg),
                                "b3d6f9a2c514" if legacy else target,
                            )

                        cfg.attributes["prepare_schema"] = bootstrap
                        command.upgrade(cfg, target)
                        conn.commit()
                    except BaseException:
                        conn.rollback()
                        raise
                    finally:
                        conn.exec_driver_sql("PRAGMA foreign_keys=ON")
                        conn.commit()
                    context = MigrationContext.configure(
                        conn, opts={"include_object": _include_schema_object}
                    )
                    differences = compare_metadata(context, db_models.Base.metadata)
                    missing = _missing_columns(differences)
                    if missing:
                        logger.error(
                            "SQLite schema is missing columns required by the running "
                            "code: %s",
                            ", ".join(missing),
                        )
                    if differences:
                        logger.warning(
                            "SQLite schema differs from Alembic models: %s", differences
                        )
            finally:
                engine.dispose()
        return db_path

    def fingerprint() -> str:
        from .worker_roles import unreadable_fingerprint

        try:
            with closing(sqlite3.connect(f"{db_path.as_uri()}?mode=ro", uri=True)) as connection:
                revision = connection.execute(
                    "SELECT version_num FROM alembic_version"
                ).fetchall()
        except sqlite3.OperationalError:
            return unreadable_fingerprint()
        if revision != [(target,)]:
            return unreadable_fingerprint()
        return f"{db_path}:{target}:{target}"

    prepare_once(
        workspace_root=db_path.parent,
        key="sqlite-alembic-schema",
        prepare=migrate,
        fingerprint_of=fingerprint,
        reuse_primary_marker=reuse_primary_marker,
    )


_GO_TABLES = {
    "session_event_progress",
    "session_pending_finalization",
    "session_finalization_retry",
    "session_memory_index_pending",
    "session_run_waiters",
    "session_run_terminals",
    "session_event_scan",
    "model_catalog_cache",
}


_RETAINED_TABLES = {
    "action_approval_events",
    "agent_board_project_runtime",
    "connector_approvals",
    "pending_chat_messages",
    "phone_devices",
    "session_runtime",
}
_RETAINED_COLUMNS = {
    "action_origins": {"private_read"},
    "agent_board_task_run": {"cleaned_at", "cleanup_state", "cleanup_lease_until", "cleanup_attempts"},
    "sessions": {"template_id", "primary_skill_id", "bound_skill_id", "entry_type"},
}
_RETAINED_INDEXES = {"agent_board_task_run": {"idx_agent_board_task_run_cleanup_state"}}


def _include_schema_object(obj, name, type_, reflected, compare_to):
    if type_ == "table" and name in _GO_TABLES:
        return False
    if not reflected or compare_to is not None:
        return True
    if type_ == "table":
        return name not in _RETAINED_TABLES
    if type_ == "column":
        return name not in _RETAINED_COLUMNS.get(obj.table.name, ())
    if type_ == "index":
        return name not in _RETAINED_INDEXES.get(obj.table.name, ())
    return True


def _missing_columns(differences) -> list[str]:
    """Columns the models require but an existing table does not have.

    ``compare_metadata`` reports everything at once: legacy tables and indexes
    that were never dropped, nullability and type drift, and real gaps.  A
    missing column is the one kind that breaks running code: whichever query
    selects it fails at runtime, and the user only sees a generic "operation
    result unavailable" message.  It therefore gets its own line instead of
    being buried in that noise.
    """
    missing: list[str] = []
    for entry in differences:
        if not isinstance(entry, tuple) or len(entry) < 4 or entry[0] != "add_column":
            continue
        _, _schema, table, column = entry[:4]
        name = getattr(column, "name", None)
        if table and name:
            missing.append(f"{table}.{name}")
    return sorted(missing)


def _run_alembic_upgrade(url: str) -> None:
    """PG/达梦下 schema 唯一真源是 Alembic。多进程首启空库会并发 CREATE TABLE
    撞车——用 pg_advisory_lock 串行化。"""
    from alembic import command
    from alembic.migration import MigrationContext
    from alembic.script import ScriptDirectory

    cfg = _alembic_config(url)
    cfg.attributes["configure_logger"] = True

    if not url.startswith("postgresql"):
        command.upgrade(cfg, "head")
        return

    heads = ScriptDirectory.from_config(cfg).get_heads()
    engine = create_engine(url, poolclass=NullPool)
    try:
        with engine.connect() as conn:
            current_heads = None
            phase = "revision lookup"
            timeout = sa.text("SELECT set_config('lock_timeout', :timeout, true)")
            settings = {"timeout": _PG_ALEMBIC_LOCK_TIMEOUT}
            try:
                with conn.begin():
                    conn.execute(timeout, settings)
                    current_heads = MigrationContext.configure(conn).get_current_heads()
                    if set(current_heads) == set(heads):
                        return
                    phase = "advisory lock"
                    logger.info(
                        "Waiting for PostgreSQL migration advisory lock (timeout %s)",
                        _PG_ALEMBIC_LOCK_TIMEOUT,
                    )
                    conn.execute(sa.text("SELECT pg_advisory_lock(:k)"), {"k": _PG_ALEMBIC_LOCK_KEY})
                # The session lock stays held on this connection until NullPool closes it.
                phase = "migration DDL"
                with conn.begin():
                    conn.execute(timeout, settings)
                    current_heads = MigrationContext.configure(conn).get_current_heads()
                    if set(current_heads) != set(heads):
                        cfg.attributes["connection"] = conn
                        command.upgrade(cfg, "head")
            except sa.exc.DBAPIError as exc:
                if getattr(exc.orig, "sqlstate", None) != "55P03":
                    raise
                message = (
                    f"PostgreSQL {phase} timed out after {_PG_ALEMBIC_LOCK_TIMEOUT} "
                    f"while upgrading from {current_heads!r} to {heads} (SQLSTATE 55P03)"
                )
                logger.error("%s. Check competing sessions in pg_locks and pg_stat_activity.", message)
                raise RuntimeError(message) from None
    finally:
        engine.dispose()


def prepare_business_database(db_path: str | Path) -> None:
    """Run the standalone startup migration for the configured business database."""
    _prepare_business_database(db_path, resolve_database_url(db_path), reuse_primary_marker=False)


def _prepare_business_database(
    db_path: str | Path, url: str, *, reuse_primary_marker: bool
) -> None:
    if url.startswith("sqlite"):
        prepare_sqlite_schema(Path(db_path), reuse_primary_marker=reuse_primary_marker)
        return
    if Path(db_path).exists():
        logger.warning(
            "检测到 %s 已存在，但当前配置了 PostgreSQL(BLADE_AGENT_DATABASE_URL)——"
            "该文件不会被自动迁移，PG 是全新库起步，旧数据需要另行手动迁移。",
            db_path,
        )
    _run_alembic_upgrade(url)


def _get_or_init(db_path: str | Path) -> tuple[Engine, sessionmaker[Session], str]:
    url = resolve_database_url(db_path)
    with _LOCK:
        if url not in _ENGINES:
            if url not in _PG_MIGRATED:
                _prepare_business_database(db_path, url, reuse_primary_marker=True)
                if not url.startswith("sqlite"):
                    _PG_MIGRATED.add(url)
            engine = _make_engine(url)
            _ENGINES[url] = engine
            _SESSIONMAKERS[url] = sessionmaker(
                bind=engine, autoflush=False, expire_on_commit=False, future=True
            )
        return _ENGINES[url], _SESSIONMAKERS[url], url


def sessionmaker_for_connection(connection) -> sessionmaker[Session]:
    """Adapter for stores' injected SQLite connections (test-owned databases)."""
    engine = create_engine(
        "sqlite://", creator=lambda: connection, poolclass=StaticPool
    )
    db_models.Base.metadata.create_all(engine)
    return sessionmaker(
        bind=engine, autoflush=False, expire_on_commit=False, future=True
    )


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
