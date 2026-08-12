"""Add platform-managed published app analytics."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "6a7b8c9d0e1f"
down_revision = "63fa293719a1"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "app_analytics_apps",
        sa.Column("app_id", sa.Text(), primary_key=True),
        sa.Column("service_key", sa.Text(), nullable=True),
        sa.Column("owner_id", sa.Text(), nullable=False),
        sa.Column("session_id", sa.Text(), nullable=True),
        sa.Column("app_name", sa.Text(), nullable=False, server_default=""),
        sa.Column("name", sa.Text(), nullable=False, server_default=""),
        sa.Column("deployment_id", sa.Text(), nullable=True),
        sa.Column("service_url", sa.Text(), nullable=True),
        sa.Column("status", sa.Text(), nullable=False, server_default=""),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
    )
    op.create_index("ix_app_analytics_apps_owner_id", "app_analytics_apps", ["owner_id"])
    op.create_index("ix_app_analytics_apps_session_id", "app_analytics_apps", ["session_id"])
    op.create_index(
        "ix_app_analytics_apps_service_key",
        "app_analytics_apps",
        ["service_key"],
        unique=True,
    )
    op.create_table(
        "app_analytics_events",
        sa.Column("event_id", sa.Text(), primary_key=True),
        sa.Column("app_id", sa.Text(), nullable=False),
        sa.Column("deployment_id", sa.Text(), nullable=True),
        sa.Column("event_type", sa.Text(), nullable=False),
        sa.Column("route", sa.Text(), nullable=False, server_default="/"),
        sa.Column("title", sa.Text(), nullable=False, server_default=""),
        sa.Column("visitor_hash", sa.Text(), nullable=False),
        sa.Column("occurred_at", sa.Text(), nullable=False),
        sa.Column("received_at", sa.Text(), nullable=False),
    )
    op.create_index(
        "idx_app_analytics_event_app_time",
        "app_analytics_events",
        ["app_id", "occurred_at"],
    )
    op.create_index(
        "idx_app_analytics_event_app_visitor",
        "app_analytics_events",
        ["app_id", "visitor_hash"],
    )


def downgrade() -> None:
    op.drop_index("idx_app_analytics_event_app_visitor", table_name="app_analytics_events")
    op.drop_index("idx_app_analytics_event_app_time", table_name="app_analytics_events")
    op.drop_table("app_analytics_events")
    op.drop_index("ix_app_analytics_apps_session_id", table_name="app_analytics_apps")
    op.drop_index("ix_app_analytics_apps_service_key", table_name="app_analytics_apps")
    op.drop_index("ix_app_analytics_apps_owner_id", table_name="app_analytics_apps")
    op.drop_table("app_analytics_apps")
