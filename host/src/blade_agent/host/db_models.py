"""host 侧 store 的 ORM 模型基类。

``Base`` 是全项目唯一的 declarative base：server 侧 14 张平台表
（``server/src/blade_agent/server/db_models.py``）与 host 侧本次迁移的
27 张表共用同一个 metadata，从而共享同一条 Alembic 版本链、同一个 PG 库。

host 不得 import server（依赖方向 server -> host），所以 engine 注册表
（``db.py``）与本文件都下沉在这里，server 侧对应模块改为 re-export。
具体表模型定义见各 store 改造后的模块（sessions/index.py、memory/store.py 等，
按工作包 02/03/04 逐个落地），不在本文件里堆放——本文件只放 Base。
"""

from __future__ import annotations

from sqlalchemy.orm import DeclarativeBase


class Base(DeclarativeBase):
    pass
