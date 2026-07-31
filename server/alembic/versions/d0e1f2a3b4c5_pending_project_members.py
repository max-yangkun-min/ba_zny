"""Stash collaborators chosen before a software-factory project exists."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op


revision: str = "d0e1f2a3b4c5"
down_revision: str | None = "c9d0e1f2a3b4"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.create_table(
        "agent_board_pending_member",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("session_id", sa.Text(), nullable=False),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "session_id", "user_id", name="idx_agent_board_pending_member_uniq"
        ),
    )
    op.create_index(
        "ix_agent_board_pending_member_session_id",
        "agent_board_pending_member",
        ["session_id"],
    )


def downgrade() -> None:
    op.drop_index(
        "ix_agent_board_pending_member_session_id",
        table_name="agent_board_pending_member",
    )
    op.drop_table("agent_board_pending_member")
