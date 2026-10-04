"""server 侧 store 的 DB 基建 —— re-export。

实现下沉到 ``blade_agent.host.db``（依赖方向 server -> host，host 不得 import
server）。见 docs/specs/260710-host-pg-migration/01-基础设施与模型.md §1。
本文件只保留公开名字，避免大范围改动 server 侧 6 个已迁 store 的 import。
"""

from __future__ import annotations

from blade_agent.host.db import (  # noqa: F401
    PG_ADMIN_BOOTSTRAP_LOCK_KEY,
    PG_PORT_POOL_LOCK_KEY,
    PG_VIBE_PORT_LOCK_KEY,
    dialect_insert,
    dispose_all,
    get_engine,
    get_sessionmaker,
    is_postgresql,
    is_sqlite,
    resolve_database_url,
    rowcount,
    sessionmaker_for_connection,
)

# 副作用 import：把 server 侧平台表模型注册进共享 Base.metadata。host/db.py
# 的 create_all 只认已注册的模型——若 host 侧 store 先触发建表而 server 模型
# 尚未 import，SQLite 新库会漏建 users/scheduled_tasks 等平台表，且该 URL 被
# 标记 schema-ready 不再重建（PR #1206 的旧 server/db.py 本就有此 import）。
from blade_agent.server import db_models as _server_db_models  # noqa: E402, F401
