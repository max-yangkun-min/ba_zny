"""flexible workspace paths

Revision ID: d3e4f5a6b7c8
Revises: b2c3d4e5f6a7
Create Date: 2026-07-23
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "d3e4f5a6b7c8"
down_revision: str | None = "b2c3d4e5f6a7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("sessions", sa.Column("workspace_path", sa.Text(), nullable=True))
    op.add_column(
        "agent_board_task",
        sa.Column("execution_json", sa.Text(), nullable=False, server_default="{}"),
    )
    op.alter_column(
        "agent_board_project",
        "dir_path",
        new_column_name="workspace_path",
        existing_type=sa.Text(),
        existing_nullable=False,
    )
    op.drop_column("agent_board_project", "source_repo_url")
    op.drop_column("agent_board_project", "code_source")


def downgrade() -> None:
    op.add_column(
        "agent_board_project",
        sa.Column("code_source", sa.Text(), nullable=False, server_default="local_git"),
    )
    op.add_column(
        "agent_board_project",
        sa.Column("source_repo_url", sa.Text(), nullable=False, server_default=""),
    )
    op.alter_column(
        "agent_board_project",
        "workspace_path",
        new_column_name="dir_path",
        existing_type=sa.Text(),
        existing_nullable=False,
    )
    op.drop_column("sessions", "workspace_path")
    op.drop_column("agent_board_task", "execution_json")
