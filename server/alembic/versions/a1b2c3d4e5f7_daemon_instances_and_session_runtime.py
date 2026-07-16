"""daemon_instances + session_runtime tables

Revision ID: a1b2c3d4e5f7
Revises: c8a1f92d4e70
Create Date: 2026-07-15

合并自 d1a2b3c4e5f6 / e2f3a4b5c6d7 / f3a4b5c6d7e8 / a1b2c3d4e5f7（原 4 步）。
新部署一步到位；已跑过全部 4 步的环境版本号 a1b2c3d4e5f7 不变。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "a1b2c3d4e5f7"
down_revision: str | None = "c8a1f92d4e70"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _table_exists(name: str) -> bool:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    return insp.has_table(name)


def upgrade() -> None:
    # 幂等：如果表已存在（老环境跑过 4 步迁移），跳过
    if _table_exists("daemon_instances"):
        return

    op.create_table(
        "daemon_instances",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column("machine_id", sa.Text(), nullable=False),
        sa.Column("label", sa.Text(), nullable=False),
        sa.Column("hostname", sa.Text(), nullable=True),
        sa.Column("os", sa.Text(), nullable=True),
        sa.Column("arch", sa.Text(), nullable=True),
        sa.Column("blade_home", sa.Text(), nullable=True),
        sa.Column("workspace", sa.Text(), nullable=True),
        sa.Column(
            "allowed_paths", sa.Text(), nullable=False, server_default='["~/"]'
        ),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("last_seen_at", sa.Text(), nullable=True),
        sa.UniqueConstraint("user_id", "machine_id", name="uq_daemon_user_machine"),
    )
    op.create_index(
        "idx_daemon_instances_user", "daemon_instances", ["user_id"]
    )

    op.create_table(
        "session_runtime",
        sa.Column("session_id", sa.Text(), primary_key=True),
        sa.Column("runtime_type", sa.Text(), nullable=False),
        sa.Column("daemon_id", sa.Text(), nullable=True),
        sa.Column("blade_home", sa.Text(), nullable=True),
        sa.Column("bound_at", sa.Text(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("session_runtime")
    op.drop_index("idx_daemon_instances_user", table_name="daemon_instances")
    op.drop_table("daemon_instances")
