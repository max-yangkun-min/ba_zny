"""agent board project favorites

Revision ID: c8a1f92d4e70
Revises: 7b2f4c91a6de
Create Date: 2026-07-14
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "c8a1f92d4e70"
down_revision: str | None = "c3f4a5b6d7e8"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "agent_board_project",
        sa.Column(
            "is_favorite", sa.Boolean(), server_default=sa.false(), nullable=False
        ),
    )


def downgrade() -> None:
    op.drop_column("agent_board_project", "is_favorite")
