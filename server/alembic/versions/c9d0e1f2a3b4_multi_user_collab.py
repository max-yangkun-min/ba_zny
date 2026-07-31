"""Multi-user collaboration: project members, task assignee user."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op


revision: str = "c9d0e1f2a3b4"
down_revision: str | None = "a9c0d1e2f3a4"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.create_table(
        "agent_board_project_member",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("project_id", sa.Integer(), nullable=False),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column("role", sa.Text(), nullable=False, server_default="member"),
        sa.Column(
            "is_favorite", sa.Boolean(), nullable=False, server_default=sa.false()
        ),
        sa.Column("added_by", sa.Text(), nullable=True),
        sa.Column("added_at", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(
            ["project_id"], ["agent_board_project.id"], ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "project_id", "user_id", name="idx_agent_board_member_uniq"
        ),
    )
    op.create_index(
        "idx_agent_board_member_user", "agent_board_project_member", ["user_id"]
    )

    op.add_column(
        "agent_board_task",
        sa.Column("assignee_user_id", sa.Text(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("agent_board_task", "assignee_user_id")
    op.drop_index(
        "idx_agent_board_member_user", table_name="agent_board_project_member"
    )
    op.drop_table("agent_board_project_member")
