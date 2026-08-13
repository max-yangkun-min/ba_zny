"""persist user feedback for eligible conversation results

Revision ID: 8b9c0d1e2f3a
Revises: 7a8b9c0d1e2f
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "8b9c0d1e2f3a"
down_revision: str | None = "7a8b9c0d1e2f"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "sessions",
        sa.Column("feedback_eligible_entry_id", sa.Text(), nullable=True),
    )
    op.create_table(
        "result_feedback",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column("session_id", sa.Text(), nullable=False),
        sa.Column("assistant_entry_id", sa.Text(), nullable=False),
        sa.Column("surface", sa.Text(), nullable=False),
        sa.Column("project_id", sa.Text(), nullable=True),
        sa.Column("helpful", sa.Boolean(), nullable=False),
        sa.Column("reason", sa.Text(), nullable=True),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(["session_id"], ["sessions.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "user_id",
            "session_id",
            "assistant_entry_id",
            name="uq_result_feedback_user_session_entry",
        ),
    )
    op.create_index(
        "idx_result_feedback_session_user",
        "result_feedback",
        ["session_id", "user_id"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("idx_result_feedback_session_user", table_name="result_feedback")
    op.drop_table("result_feedback")
    op.drop_column("sessions", "feedback_eligible_entry_id")
