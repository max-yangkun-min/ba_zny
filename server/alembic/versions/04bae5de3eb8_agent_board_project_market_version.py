"""Persist the last known / in-flight blade-os marketplace version observed
for each software-factory project's current marketplace listing, used to
detect real version changes before triggering AI review-summary
regeneration, and to arbitrate (via a listing-scoped, token-owned claim)
between concurrently in-flight regenerations so an older, slower task can't
overwrite a newer one's result with stale data."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op


revision: str = "04bae5de3eb8"
down_revision: str | None = "9c0d1e2f3a4b"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.create_table(
        "agent_board_project_market_version",
        sa.Column("project_id", sa.Integer(), nullable=False),
        sa.Column("listing_id", sa.Text(), nullable=True),
        sa.Column("last_known_version", sa.Integer(), nullable=True),
        sa.Column("pending_version", sa.Integer(), nullable=True),
        sa.Column("pending_token", sa.Text(), nullable=True),
        sa.Column("pending_started_at", sa.Text(), nullable=True),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["agent_board_project.id"],
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("project_id"),
    )


def downgrade() -> None:
    op.drop_table("agent_board_project_market_version")
