"""drop the chat_projects compatibility view

`b4d8f02c7a19` 改名时给旧表名补了一个只读视图 `chat_projects`，想给旧二进制
留一条读路。复核后确认它保护不到任何真实读者：列 `sessions.chat_project_id`
已经改名，旧镜像的会话查询照样报错，视图救不回任何东西。所以这里删掉它。

用追加一条 revision 而不是改历史迁移：已经跑到过 head 的环境（本地/测试 PG、
跟 main 的 beta 部署）会永久留一个没人读的孤儿视图，只有新 revision 才清得掉。
对没跑过 `b4d8f02c7a19` 的环境，`DROP VIEW IF EXISTS` 是无害空操作。

Revision ID: c5e1a70d3f82
Revises: b4d8f02c7a19
Create Date: 2026-09-11
"""

from typing import Sequence

from alembic import op

revision: str = "c5e1a70d3f82"
down_revision: str | None = "b4d8f02c7a19"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute("DROP VIEW IF EXISTS chat_projects")


def downgrade() -> None:
    op.execute("CREATE VIEW chat_projects AS SELECT * FROM chat_groups")
