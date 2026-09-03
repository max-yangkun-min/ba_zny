"""Add shared session activity leases."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "fa0b1c2d3e4f"
down_revision = "1a2b3c4d5e6f"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "session_activity_lease",
        sa.Column("session_id", sa.Text(), nullable=False),
        sa.Column("owner_id", sa.Text(), nullable=False),
        sa.Column("lease_token", sa.Text(), nullable=False),
        sa.Column("generation", sa.Integer(), server_default=sa.text("1"), nullable=False),
        sa.Column("status", sa.Text(), server_default="running", nullable=False),
        sa.Column("heartbeat_at", sa.Text(), nullable=False),
        sa.Column("expires_at", sa.Text(), nullable=False),
        sa.Column("started_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("session_id"),
        sa.ForeignKeyConstraint(
            ["session_id"], ["sessions.id"], ondelete="CASCADE",
        ),
    )
    op.create_index(
        "idx_session_activity_lease_expiry",
        "session_activity_lease",
        ["status", "expires_at"],
    )


def downgrade() -> None:
    op.drop_index("idx_session_activity_lease_expiry", table_name="session_activity_lease")
    op.drop_table("session_activity_lease")
