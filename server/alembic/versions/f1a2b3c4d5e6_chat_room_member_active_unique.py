"""Unique active room membership: one seat per user, one name per room.

成员是软删（``removed_at`` 可空），所以唯一性只能是**部分**唯一索引——只约束活跃
行，移除之后可以重新加。两条不变量：

* 同一个人不能在一份名册里占两个活跃位置——不挡的话 ``find_user_member`` 会在读的
  时候抛 ``MultipleResultsFound``，而 ``remove_member`` 只软删一行，另一行还留着，
  被"移除"的人仍然有权限。
* 同一个房间里的显示名唯一——@ 提及按显示名解析，重名之后分不清该叫谁。

``store.add_member`` 里那次预查是**进程内**锁保护的，多 worker 部署下两个 worker
可以同时通过预查再同时提交，所以这条不变量必须由数据库兑现。

先在加索引前清掉可能已经存在的重复活跃行：老库里如果已经因为上面那个竞态写进了
重复，直接建唯一索引会失败，把整个迁移卡住。
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "f1a2b3c4d5e6"
down_revision = "8ec60a21f359"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # 同一个 (room_id, user_id, kind='user') 有多行活跃时保留最早加入的那行。
    op.execute(
        sa.text(
            """
            DELETE FROM chat_room_member
            WHERE kind = 'user'
              AND removed_at IS NULL
              AND id NOT IN (
                SELECT keep.id FROM (
                  SELECT id,
                         ROW_NUMBER() OVER (
                           PARTITION BY room_id, user_id ORDER BY joined_at, id
                         ) AS rn
                  FROM chat_room_member
                  WHERE kind = 'user' AND removed_at IS NULL
                ) AS keep
                WHERE keep.rn = 1
              )
            """
        )
    )
    # 同一个 (room_id, display_name) 有多行活跃时同样保留最早的那行。
    op.execute(
        sa.text(
            """
            DELETE FROM chat_room_member
            WHERE removed_at IS NULL
              AND id NOT IN (
                SELECT keep.id FROM (
                  SELECT id,
                         ROW_NUMBER() OVER (
                           PARTITION BY room_id, display_name ORDER BY joined_at, id
                         ) AS rn
                  FROM chat_room_member
                  WHERE removed_at IS NULL
                ) AS keep
                WHERE keep.rn = 1
              )
            """
        )
    )

    op.create_index(
        "uq_chat_room_member_active_user",
        "chat_room_member",
        ["room_id", "user_id"],
        unique=True,
        sqlite_where=sa.text("removed_at IS NULL AND kind = 'user'"),
        postgresql_where=sa.text("removed_at IS NULL AND kind = 'user'"),
    )
    op.create_index(
        "uq_chat_room_member_active_name",
        "chat_room_member",
        ["room_id", "display_name"],
        unique=True,
        sqlite_where=sa.text("removed_at IS NULL"),
        postgresql_where=sa.text("removed_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_index(
        "uq_chat_room_member_active_name",
        table_name="chat_room_member",
        sqlite_where=sa.text("removed_at IS NULL"),
        postgresql_where=sa.text("removed_at IS NULL"),
    )
    op.drop_index(
        "uq_chat_room_member_active_user",
        table_name="chat_room_member",
        sqlite_where=sa.text("removed_at IS NULL AND kind = 'user'"),
        postgresql_where=sa.text("removed_at IS NULL AND kind = 'user'"),
    )
