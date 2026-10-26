"""phone_devices: 用户接进来的手机。

接入密钥是用户级的（user_preferences 的 phone.key），不在这张表里。
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = "c4a6d2f81b37"
down_revision: str | None = "b38d6c1420af"
branch_labels: str | None = None
depends_on: str | None = None


def _table_exists(name: str) -> bool:
    return sa.inspect(op.get_bind()).has_table(name)


def upgrade() -> None:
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


def downgrade() -> None:
    for index, table in (
        ("idx_phone_devices_session", "phone_devices"),
        ("idx_phone_devices_user", "phone_devices"),
    ):
        if _table_exists(table):
            op.drop_index(index, table_name=table)
    if _table_exists("phone_devices"):
        op.drop_table("phone_devices")
