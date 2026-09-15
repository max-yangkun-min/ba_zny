"""运营中心趋势的每日预聚合表。

明细的聚合从请求路径搬到后台（server/src/blade_agent/server/admin_dashboard/rollup.py）。
两张表都是纯派生缓存：删掉只会让下一轮对账重建，不影响任何真源数据。
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "7c2e9b4a1f30"
down_revision = "a9b8c7d6e5f4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "admin_trend_daily",
        sa.Column("day", sa.Text(), nullable=False),
        sa.Column("calls", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("errors", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("latency_bins", sa.Text(), server_default="{}", nullable=False),
        sa.Column("built_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("day"),
    )
    op.create_table(
        "admin_trend_daily_user",
        sa.Column("day", sa.Text(), nullable=False),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("day", "user_id"),
    )
    op.create_index(
        "idx_admin_trend_daily_user_user",
        "admin_trend_daily_user",
        ["user_id"],
    )


def downgrade() -> None:
    op.drop_index("idx_admin_trend_daily_user_user", table_name="admin_trend_daily_user")
    op.drop_table("admin_trend_daily_user")
    op.drop_table("admin_trend_daily")
