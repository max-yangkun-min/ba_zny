"""Persist prompt queue entries."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "f9a0b1c2d3e4"
down_revision = ("f8b9c0d1e2f3", "4d8e91f2a6c3")
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "pending_chat_messages",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("session_id", sa.Text(), nullable=False),
        sa.Column("message", sa.Text(), nullable=False),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "idx_pending_chat_messages_session",
        "pending_chat_messages",
        ["session_id", "id"],
    )


def downgrade() -> None:
    op.drop_index("idx_pending_chat_messages_session", table_name="pending_chat_messages")
    op.drop_table("pending_chat_messages")
