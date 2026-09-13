"""Keep the agent's own name alongside its in-room display name."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "827ece0f97eb"
down_revision = "715f17b24106"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "chat_room_member",
        sa.Column("source_name", sa.Text(), nullable=False, server_default=""),
    )


def downgrade() -> None:
    op.drop_column("chat_room_member", "source_name")
