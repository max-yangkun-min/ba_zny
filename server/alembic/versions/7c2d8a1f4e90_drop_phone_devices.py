"""drop phone_devices: 手机改走 daemon 体系（os=android 的 daemon instance）。

remote-adb 的 phone_devices 表（设备登记 + 会话绑定）已被废弃：手机现在和电脑
一样是 daemon device，登记在同表的 daemon_instances 里，靠 os=android 区分、
在「手机」板块展示。这里只删表，不迁数据——旧手机登记没有保留价值，重新连一次
就会按新机制登记成 daemon instance。
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = "7c2d8a1f4e90"
down_revision: str | None = "f4328a1b2c3d"
branch_labels: str | None = None
depends_on: str | None = None


def _table_exists(name: str) -> bool:
    return sa.inspect(op.get_bind()).has_table(name)


def upgrade() -> None:
    if _table_exists("phone_devices"):
        op.drop_index("idx_phone_devices_session", table_name="phone_devices")
        op.drop_index("idx_phone_devices_user", table_name="phone_devices")
        op.drop_table("phone_devices")


def downgrade() -> None:
    if not _table_exists("phone_devices"):
        op.create_table(
            "phone_devices",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("user_id", sa.Text(), nullable=False),
            sa.Column("serial", sa.Text(), nullable=False),
            sa.Column("label", sa.Text(), nullable=False),
            sa.Column("model", sa.Text(), nullable=True),
            sa.Column("android_version", sa.Text(), nullable=True),
            sa.Column("session_id", sa.Text(), nullable=True),
            sa.Column("enabled_at", sa.Text(), nullable=True),
            sa.Column("created_at", sa.Text(), nullable=False),
            sa.Column("last_seen_at", sa.Text(), nullable=True),
            sa.PrimaryKeyConstraint("id", name="pk_phone_devices"),
            sa.UniqueConstraint("user_id", "serial", name="uq_phone_devices_user_serial"),
        )
        op.create_index("idx_phone_devices_user", "phone_devices", ["user_id"])
        op.create_index("idx_phone_devices_session", "phone_devices", ["session_id"])
