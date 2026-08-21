"""Add short_id to published-app analytics rows (public domain identifier).

Revision ID: 74ab12cd34ef
Revises: 9c0d1e2f3a4b
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = "74ab12cd34ef"
down_revision: str | None = "9c0d1e2f3a4b"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.add_column(
        "app_analytics_apps",
        sa.Column("short_id", sa.Text(), nullable=True),
    )
    op.create_index(
        "ix_app_analytics_apps_short_id",
        "app_analytics_apps",
        ["short_id"],
        unique=True,
    )


def downgrade() -> None:
    op.drop_index("ix_app_analytics_apps_short_id", table_name="app_analytics_apps")
    op.drop_column("app_analytics_apps", "short_id")
