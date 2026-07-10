"""Alembic 环境。

只在 PostgreSQL(BLADE_AGENT_DATABASE_URL 非 sqlite)时被调用——见
blade_agent.host.db::_run_alembic_upgrade。SQLite 走
db_models.Base.metadata.create_all,不经过这里。
"""

from __future__ import annotations

import os
from logging.config import fileConfig

from alembic import context
from sqlalchemy import engine_from_config, pool

config = context.config

if config.config_file_name is not None:
    # disable_existing_loggers 默认 True：会把 alembic.ini [loggers] 没列出的全部
    # logger（含 blade_agent.* 应用日志）永久 disabled——PG 模式下 alembic upgrade
    # 在进程启动早期跑一次，之后整个进程的应用日志就此静默，且无法恢复。
    fileConfig(config.config_file_name, disable_existing_loggers=False)

# 两个 import 都要有：server 14 张 + host 27 张表模型都要注册进同一个 Base.metadata
# （二者共用 blade_agent.host.db_models.Base）。只 import 一个会导致 autogenerate
# 把另一半表当成"数据库里有、模型里没有"而生成 DROP。
from blade_agent.host import db_models as host_db_models  # noqa: E402
from blade_agent.server import db_models as server_db_models  # noqa: E402

assert host_db_models.Base is server_db_models.Base, "host/server 必须共用同一个 Base"
target_metadata = host_db_models.Base.metadata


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
