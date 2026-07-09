"""Alembic 环境。

只在 PostgreSQL(BLADE_AGENT_DATABASE_URL 非 sqlite)时被调用——见
server/src/blade_agent/server/db.py::_run_alembic_upgrade。SQLite 走
db_models.Base.metadata.create_all,不经过这里。
"""

from __future__ import annotations

import os
from logging.config import fileConfig

from alembic import context
from sqlalchemy import engine_from_config, pool

config = context.config

if config.config_file_name is not None:
    fileConfig(config.config_file_name)

from blade_agent.server import db_models  # noqa: E402

target_metadata = db_models.Base.metadata


def _get_url() -> str:
    """优先用 db.py 程序化调用时塞进 config 的 sqlalchemy.url(生产路径:
    db.py::_run_alembic_upgrade 已经解析好 URL 并 set_main_option)；命令行手动跑
    (如生成 baseline 迁移、本地调试)时回退读 BLADE_AGENT_DATABASE_URL 原始值。"""
    configured = config.get_main_option("sqlalchemy.url")
    if configured:
        return configured
    raw = (os.environ.get("BLADE_AGENT_DATABASE_URL") or "").strip()
    if not raw:
        raise RuntimeError(
            "alembic env.py 需要 BLADE_AGENT_DATABASE_URL,或由调用方 set_main_option"
        )
    if raw.startswith("postgres://"):
        raw = raw.replace("postgres://", "postgresql://", 1)
    if raw.startswith("postgresql://"):
        raw = raw.replace("postgresql://", "postgresql+psycopg://", 1)
    return raw


def run_migrations_offline() -> None:
    url = _get_url()
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    section = config.get_section(config.config_ini_section) or {}
    section["sqlalchemy.url"] = _get_url()
    connectable = engine_from_config(section, prefix="sqlalchemy.", poolclass=pool.NullPool)
    with connectable.connect() as connection:
        context.configure(connection=connection, target_metadata=target_metadata)
        with context.begin_transaction():
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
