"""server 侧 store 的共享 DB 基建。

默认 SQLite(零改动);配 env ``BLADE_AGENT_DATABASE_URL``(非 sqlite)后切 PostgreSQL,
schema 由 Alembic(``server/alembic/``)管理。engine 按【解析后的 URL】缓存——不是全局
单例——因为测试不经过 ``init_deps``，会直接用不同的 tmp_path 构造各个 store（见
tests/conftest.py、tests/test_scheduled_task_store.py 等），每个 tmp_path 必须解析出
独立的 sqlite engine；而生产 6 个 store 传的是同一个 ``workspace/.sessions.db``，天然
解析到同一个 URL、命中缓存、共享一套 PG 连接池。

host 侧的 8 个 store（sessions/memory/agent_board/software_factory/...）继续走裸
sqlite3（``host/sqlite_utils.py``），不受这里影响——PG 模式下 ``.sessions.db`` 与 PG
两者并存是本次迁移的设计边界，不是遗留。
"""

from __future__ import annotations

import logging
import os
import threading
from pathlib import Path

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

# advisory lock key —— ba 专用，避开 bh(728312)/其它服务占用的常量。
_PG_ALEMBIC_LOCK_KEY = 728313
# 02(auth.py)的 ensure_admin_from_env_or_bootstrap 用它做跨进程 bootstrap 竞态保护。
PG_ADMIN_BOOTSTRAP_LOCK_KEY = 728314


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
        # scheduled_task_runs 的 ON DELETE CASCADE 依赖它；SQLite 默认关闭外键约束。
        cur.execute("PRAGMA foreign_keys=ON")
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
    _SQLITE_SCHEMA_READY.add(url)


def _server_dir() -> Path:
    # db.py 位于 server/src/blade_agent/server/db.py -> parents[3] = server/
    server_dir = Path(__file__).resolve().parents[3]
    assert (server_dir / "alembic.ini").exists(), (
        f"expected server/alembic.ini at {server_dir}, layout drifted?"
    )
    return server_dir


def _run_alembic_upgrade(url: str) -> None:
    """PG/达梦下 schema 唯一真源是 Alembic。多进程首启空库会并发 CREATE TABLE
    撞车——用 pg_advisory_lock 串行化。"""
    from alembic import command
    from alembic.config import Config

    server_dir = _server_dir()
    cfg = Config(str(server_dir / "alembic.ini"))
    cfg.set_main_option("script_location", str(server_dir / "alembic"))
    cfg.set_main_option("sqlalchemy.url", url)

    if not url.startswith("postgresql"):
        command.upgrade(cfg, "head")
        return

    lock_engine = create_engine(url, poolclass=NullPool)
    try:
        with lock_engine.connect() as conn:
            conn.execute(sa.text("SELECT pg_advisory_lock(:k)"), {"k": _PG_ALEMBIC_LOCK_KEY})
            conn.commit()
            try:
                command.upgrade(cfg, "head")
            finally:
                conn.execute(sa.text("SELECT pg_advisory_unlock(:k)"), {"k": _PG_ALEMBIC_LOCK_KEY})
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
    return _pg_insert if session.get_bind().dialect.name == "postgresql" else _sqlite_insert


def is_postgresql(session: Session) -> bool:
    return session.get_bind().dialect.name == "postgresql"


def rowcount(result: sa.engine.Result) -> int:
    """``Session.execute()`` 的静态返回类型是泛化的 ``Result[Any]``，pyright 因此
    看不到 ``.rowcount``；DML(update/delete)语句在运行时总是 ``CursorResult``
    而带此属性。集中在这一处做类型收窄，调用点不必各自 ``# type: ignore``。"""
    return result.rowcount  # type: ignore[attr-defined]
