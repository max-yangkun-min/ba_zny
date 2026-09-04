"""Let a plain conversation own a task container.

Non-software conversations have no software-factory project, so board tasks
were out of reach for them. ``owner_session_id`` marks the invisible project
row that holds one conversation's tasks; it stays NULL on real projects.
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op


revision: str = "b7c8d9e0f1a2"
down_revision: str | None = "fa0b1c2d3e4f"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.add_column(
        "agent_board_project",
        sa.Column("owner_session_id", sa.Text(), nullable=True),
    )
    op.create_index(
        "uq_agent_board_project_owner_session",
        "agent_board_project",
        ["owner_session_id"],
        unique=True,
    )


def downgrade() -> None:
    op.drop_index(
        "uq_agent_board_project_owner_session",
        table_name="agent_board_project",
    )
    op.drop_column("agent_board_project", "owner_session_id")
