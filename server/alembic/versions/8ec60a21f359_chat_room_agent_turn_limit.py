"""Per-room cap on consecutive agent messages."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "8ec60a21f359"
down_revision = "827ece0f97eb"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "chat_room",
        sa.Column(
            "agent_turn_limit", sa.Integer(), nullable=False, server_default="20"
        ),
    )


def downgrade() -> None:
    op.drop_column("chat_room", "agent_turn_limit")
