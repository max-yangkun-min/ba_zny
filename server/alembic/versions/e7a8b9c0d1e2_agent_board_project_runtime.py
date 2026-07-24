"""Persist the immutable runtime binding owned by each software-factory project."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op


revision: str = "e7a8b9c0d1e2"
down_revision: str | None = "d3e4f5a6b7c8"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.create_table(
        "agent_board_project_runtime",
        sa.Column("project_id", sa.Integer(), nullable=False),
        sa.Column("runtime_type", sa.Text(), nullable=False),
        sa.Column("daemon_id", sa.Text(), nullable=True),
        sa.Column("bound_at", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["agent_board_project.id"],
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("project_id"),
    )


def downgrade() -> None:
    op.drop_table("agent_board_project_runtime")
