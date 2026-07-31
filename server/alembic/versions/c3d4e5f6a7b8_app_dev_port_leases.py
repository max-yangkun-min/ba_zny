"""add App Dev port leases

Revision ID: c3d4e5f6a7b8
Revises: f2a3b4c5d6e7
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "c3d4e5f6a7b8"
down_revision = "f2a3b4c5d6e7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "app_dev_port_lease",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("host_id", sa.Text(), nullable=False),
        sa.Column("scope_kind", sa.Text(), nullable=False),
        sa.Column("scope_id", sa.Text(), nullable=False),
        sa.Column("runtime_user_id", sa.Text(), nullable=False),
        sa.Column("service_name", sa.Text(), nullable=False),
        sa.Column("host_port", sa.Integer(), nullable=False),
        sa.Column("preview_path", sa.Text(), nullable=True),
        sa.Column("acquired_at", sa.Text(), nullable=False),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "host_id",
            "runtime_user_id",
            "host_port",
            name="uq_app_dev_port_lease_port",
        ),
        sa.UniqueConstraint(
            "host_id",
            "scope_kind",
            "scope_id",
            "runtime_user_id",
            "service_name",
            name="uq_app_dev_port_lease_service",
        ),
    )
    op.create_index(
        "idx_app_dev_port_lease_scope",
        "app_dev_port_lease",
        ["scope_kind", "scope_id", "runtime_user_id"],
    )


def downgrade() -> None:
    op.drop_index(
        "idx_app_dev_port_lease_scope",
        table_name="app_dev_port_lease",
    )
    op.drop_table("app_dev_port_lease")
