"""Built-in room agent adapter state (its own read cursor)."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "dd4f3a00700f"
down_revision = "b73406c47fd9"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "chat_room_builtin_agent_state",
        sa.Column("member_id", sa.Text(), primary_key=True),
        sa.Column(
            "last_ingested_seq", sa.Integer(), nullable=False, server_default="0"
        ),
        sa.Column("updated_at", sa.Text(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("chat_room_builtin_agent_state")
