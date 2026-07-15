"""daemon instances: add machine_id, drop key/revoked_at

Revision ID: f3a4b5c6d7e8
Revises: e2f3a4b5c6d7
Create Date: 2026-07-15
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "f3a4b5c6d7e8"
down_revision: str | None = "e2f3a4b5c6d7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "daemon_instances",
        sa.Column("machine_id", sa.Text(), nullable=True),
    )
    # 填充已有行的 machine_id（用 id 作为临时值）
    conn = op.get_bind()
    conn.execute(
        sa.text(
            "UPDATE daemon_instances SET machine_id = id WHERE machine_id IS NULL"
        )
    )
    op.alter_column("daemon_instances", "machine_id", nullable=False)

    # 删除旧列
    op.drop_index("idx_daemon_instances_key_active", table_name="daemon_instances")
    op.drop_column("daemon_instances", "key")
    op.drop_column("daemon_instances", "revoked_at")

    # 新增唯一约束
    op.create_unique_constraint(
        "uq_daemon_user_machine", "daemon_instances", ["user_id", "machine_id"]
    )


def downgrade() -> None:
    op.drop_constraint("uq_daemon_user_machine", "daemon_instances")
    op.add_column(
        "daemon_instances",
        sa.Column("key", sa.Text(), nullable=True),
    )
    op.add_column(
        "daemon_instances",
        sa.Column("revoked_at", sa.Text(), nullable=True),
    )
    op.drop_column("daemon_instances", "machine_id")
