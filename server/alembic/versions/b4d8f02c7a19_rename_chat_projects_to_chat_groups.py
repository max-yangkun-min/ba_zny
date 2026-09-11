"""rename chat projects to chat groups

聊天界面的「项目」概念统一改名为「分组」：表 `chat_projects` -> `chat_groups`，
列 `sessions.chat_project_id` -> `sessions.chat_group_id`，两个索引同步改名。

只改名不重建：分组和分组指令是用户数据，`ALTER TABLE ... RENAME` 保留全部行。
改完补一个只读视图 `chat_projects`，让旧二进制仍能按旧表名读到同一份数据；
视图不可写，老代码写旧名会立刻报错而不是静默丢数据。旧列名没有等价手段，
不做兼容（见 PR 描述）。

Revision ID: b4d8f02c7a19
Revises: cacf876603f4
Create Date: 2026-09-11
"""

from typing import Sequence

from alembic import op

revision: str = "b4d8f02c7a19"
down_revision: str | None = "cacf876603f4"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.rename_table("chat_projects", "chat_groups")
    op.execute(
        "ALTER INDEX idx_chat_projects_user_updated RENAME TO idx_chat_groups_user_updated"
    )
    op.alter_column("sessions", "chat_project_id", new_column_name="chat_group_id")
    op.execute(
        "ALTER INDEX idx_sessions_chat_project RENAME TO idx_sessions_chat_group"
    )
    op.execute("CREATE VIEW chat_projects AS SELECT * FROM chat_groups")


def downgrade() -> None:
    op.execute("DROP VIEW IF EXISTS chat_projects")
    op.rename_table("chat_groups", "chat_projects")
    op.execute(
        "ALTER INDEX idx_chat_groups_user_updated RENAME TO idx_chat_projects_user_updated"
    )
    op.alter_column("sessions", "chat_group_id", new_column_name="chat_project_id")
    op.execute(
        "ALTER INDEX idx_sessions_chat_group RENAME TO idx_sessions_chat_project"
    )
